import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_REPOSITORY_BORROWER_BYTES,
  MAX_REPOSITORY_DIAGNOSTIC_CHARS,
  MAX_REPOSITORY_DIRTY_APPROVAL_BYTES,
  MAX_GIT_STATUS_SUMMARY_CHARS,
  MAX_REPOSITORY_LEASE_BYTES,
  acquireRepositoryMutationLease,
  reserveRepositoryReview,
  finalizeRepositoryReview,
  repositoryReviewReservationPath,
  withRepositoryReviewReservation,
  type ReviewCheckoutEvidence,
  assertRepositoryGitIdentity,
  captureRepositoryGitSnapshot,
  classifyRepositoryAccess,
  finalizeRepositoryMutationBorrower,
  finalizeRepositoryMutationLease,
  formatRepositoryAdmissionDiagnostic,
  formatRepositoryBorrowerDiagnostic,
  inspectRepositoryMutationBorrower,
  inspectRepositoryMutationLease,
  publishRepositoryDirtyBorrowApproval,
  quarantineRepositoryMutationLease,
  readProcessFingerprint,
  registerRepositoryMutationBorrower,
  releaseRepositoryMutationBorrower,
  releaseRepositoryMutationLease,
  repositoryDirtyBorrowApprovalPath,
  repositoryGitSnapshotsEqual,
  repositoryMutationBorrowerPath,
  repositoryMutationLeasePath,
  transferRepositoryMutationBorrower,
  transferRepositoryMutationLease,
  updateRepositoryMutationLeaseGitSnapshot,
  type ProcessFingerprint,
  type RepositoryAdmissionDependencies,
  type RepositoryDirtyBorrowApproval,
  type RepositoryGitSnapshot,
} from "../index.js";
import { installGitStateRecorder } from "../../../../test/helpers/git-state-recorder.js";

// Test processes never inherit live deployment/task/registry authority.
for (const key of Object.keys(process.env)) if (key.startsWith("PA_") && key !== "PA_SQLITE_NATIVE_BINDING") delete process.env[key];
const isolatedState = mkdtempSync(join(tmpdir(), "pa-admission-private-tests-"));
process.env["PA_AI_USAGE_HOME"] = join(isolatedState, "usage");
process.env["PA_REGISTRY_DB"] = join(isolatedState, "registry.db");
process.env["PA_PLATFORM_CONFIG"] = join(isolatedState, "config");
test.after(() => rmSync(isolatedState, { recursive: true, force: true }));

const snapshot: RepositoryGitSnapshot = Object.freeze({
  branch: "feature/PAP-191-ppa-parent-lease-inheritance",
  head: "a".repeat(40),
  stagedCount: 0,
  unstagedCount: 0,
  untrackedCount: 0,
  dirty: false,
  statusSummary: "",
});

function completeSnapshot(root: string, path = "ticket-work.ts", xy = ".M", head = "d".repeat(40), branch = snapshot.branch): RepositoryGitSnapshot {
  return captureRepositoryGitSnapshot(root, (args) => {
    if (args[0] === "symbolic-ref") return `${branch}\n`;
    if (args[0] === "rev-parse") return `${head}\n`;
    if (args[0] === "status") return `1 ${xy} N... 100644 100644 100644 ${"e".repeat(40)} ${"e".repeat(40)} ${path}\0`;
    throw new Error(`unexpected Git command: ${args.join(" ")}`);
  });
}

function completeCleanSnapshot(root: string, head = "d".repeat(40), branch = snapshot.branch): RepositoryGitSnapshot {
  return captureRepositoryGitSnapshot(root, (args) => {
    if (args[0] === "symbolic-ref") return `${branch}\n`;
    if (args[0] === "rev-parse") return `${head}\n`;
    if (args[0] === "status") return "";
    throw new Error(`unexpected Git command: ${args.join(" ")}`);
  });
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fixture(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `pa-repository-admission-${name}-`));
  mkdirSync(join(root, ".git"));
  return root;
}

function fingerprint(pid = 41001, startTimeTicks = "123456"): ProcessFingerprint {
  return Object.freeze({ pid, startTimeTicks, bootId: "test-boot-id" });
}

function dependencies(live?: ProcessFingerprint): RepositoryAdmissionDependencies {
  let token = 0;
  return {
    getProcessFingerprint: (pid) => live?.pid === pid ? live : undefined,
    runGit: () => { throw new Error("unexpected Git call"); },
    now: () => new Date("2026-09-05T13:00:00.000Z"),
    createToken: () => `token-${++token}`,
    isDeploymentRunning: () => true,
  };
}

function familyDependencies(live: readonly ProcessFingerprint[]): RepositoryAdmissionDependencies {
  let token = 0;
  return {
    getProcessFingerprint: (pid) => live.find((candidate) => candidate.pid === pid),
    runGit: () => { throw new Error("unexpected Git call"); },
    now: () => new Date("2026-09-11T13:00:00.000Z"),
    createToken: () => `family-token-${++token}`,
    isDeploymentRunning: () => true,
  };
}

const transitionPolicy = Object.freeze({
  developBranch: "develop",
  executionFeatureBranchPattern: "feature/<ticket>-<topic>",
  ticketProject: "pa-platform",
  ticketFeatureBranchPattern: "feature/<ticket>-<topic>",
});

function transitionFixture(name: string): { root: string; gitDir: string; gitCommonDir: string } {
  const root = mkdtempSync(join(tmpdir(), `pa-repository-transition-${name}-`));
  git(["init", "-b", "develop"], root);
  git(["config", "user.email", "test@example.com"], root);
  git(["config", "user.name", "Test"], root);
  writeFileSync(join(root, "README.md"), "# transition\n");
  git(["add", "README.md"], root);
  git(["commit", "-m", "initial"], root);
  git(["update-ref", "refs/remotes/origin/develop", "HEAD"], root);
  return {
    root,
    gitDir: git(["rev-parse", "--path-format=absolute", "--git-dir"], root),
    gitCommonDir: git(["rev-parse", "--path-format=absolute", "--git-common-dir"], root),
  };
}

function acquire(root: string, owner: ProcessFingerprint, extra: { force?: boolean; token?: string; deps?: RepositoryAdmissionDependencies } = {}) {
  const deps = extra.deps ?? dependencies(owner);
  return acquireRepositoryMutationLease({
    canonicalRepoKey: "fixture",
    canonicalRepoRoot: root,
    deploymentId: `d-${owner.pid}`,
    deploymentDirectory: join(root, "deployment"),
    runtime: "pi",
    mode: "implement",
    pid: owner.pid,
    processFingerprint: owner,
    ownershipToken: extra.token,
    gitSnapshot: snapshot,
    force: extra.force,
    dependencies: deps,
  });
}

function reviewReservationFixture() {
  const prior = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PA_|PI_|GIT_)/.test(key)));
  for (const key of Object.keys(prior)) delete process.env[key];
  const dir = mkdtempSync(join(tmpdir(), "pa-review-reservation-"));
  const repo = join(dir, "repo"); const worktree = join(dir, "candidate"); mkdirSync(repo);
  git(["init", "-b", "develop"], repo); git(["config", "user.email", "test@example.com"], repo); git(["config", "user.name", "Test"], repo);
  git(["commit", "--allow-empty", "-m", "initial"], repo);
  const branch = "feature/ALT-7-candidate";
  git(["worktree", "add", "-b", branch, worktree, "HEAD"], repo);
  const head = git(["rev-parse", "HEAD"], worktree);
  const checkout: ReviewCheckoutEvidence = {
    kind: "existing-review-checkout", repoKey: "generic-repo", repoRoot: repo, worktreeRoot: worktree,
    ticket: "ALT-7", branch, branchState: "materialized", baseSha: head, headSha: head, featureSha: head,
    approvedReference: { sha: head, matrixSource: "agent-teams/requirements/artifacts/approved.md",
      matrixAuthoritySha256: "a".repeat(64), matrixApprovalEvidence: "ALT-7 comment c-approved by sinh" },
    leaseId: "lease-7", leaseHolder: "pa:generic-repo:ALT-7",
    repositoryGitDir: git(["rev-parse", "--absolute-git-dir"], worktree), repositoryGitCommonDir: join(repo, ".git"),
    gitSnapshot: captureRepositoryGitSnapshot(worktree),
  };
  return { dir, repo, worktree, checkout, cleanup: () => {
    rmSync(dir, { recursive: true, force: true });
    for (const key of Object.keys(process.env).filter((key) => /^(PA_|PI_|GIT_)/.test(key))) delete process.env[key];
    for (const [key, value] of Object.entries(prior)) if (value !== undefined) process.env[key] = value;
  } };
}

test("opaque historical runtime ownership remains a live blocker even with force", () => {
  const root = fixture("historical-runtime");
  try {
    const owner = fingerprint();
    const held = acquire(root, owner);
    assert.equal(held.status, "acquired");
    const path = repositoryMutationLeasePath(root);
    const historical = { ...JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>, runtime: "unsupported-synthetic" };
    writeFileSync(path, JSON.stringify(historical));
    const before = readFileSync(path);
    const inspection = inspectRepositoryMutationLease(root, dependencies(owner));
    assert.equal(inspection.state, "live");
    assert.equal(inspection.lease?.runtime, "unsupported-synthetic");
    const blocked = acquire(root, fingerprint(41002), { force: true, deps: dependencies(owner) });
    assert.equal(blocked.status, "rejected");
    assert.deepEqual(readFileSync(path), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const reviewAuthorization = "review-auth:11111111-1111-4111-8111-111111111111";

test("review reservation finalizes only matching terminal evidence", () => {
  const f = reviewReservationFixture();
  try {
    const reserve = () => reserveRepositoryReview({ checkout: f.checkout, deploymentId: "d-abcdef", authorizationId: reviewAuthorization, rereadCheckout: () => f.checkout });
    const reservation = reserve(); const path = repositoryReviewReservationPath(f.worktree);
    const bytes = readFileSync(path);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.throws(reserve, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
    let publications = 0;
    const finalize = (value = reservation, terminal = true) => finalizeRepositoryReview({ reservation: value, verifyTerminal: () => terminal,
      publishFinalEvidence: (evidence) => { publications++; assert.equal(evidence.leaseDisposition, "retained"); assert.deepEqual(evidence.checkout, f.checkout); assert.deepEqual(evidence.finalGitSnapshot, f.checkout.gitSnapshot); assert.equal("reservationToken" in evidence, false); assert.equal("authorizationId" in evidence, false); } });
    for (const value of [
      { ...reservation, reservationToken: "wrong" }, { ...reservation, deploymentId: "d-123456" },
      { ...reservation, authorizationId: "review-auth:22222222-2222-4222-8222-222222222222" },
      { ...reservation, checkout: { ...f.checkout, leaseId: "other" } },
    ]) { assert.equal(finalize(value), "mismatch"); assert.deepEqual(readFileSync(path), bytes); }
    assert.equal(finalize(reservation, false), "not-terminal"); assert.equal(publications, 0);
    assert.throws(() => finalizeRepositoryReview({ reservation, verifyTerminal: () => true, publishFinalEvidence: () => { throw new Error("publication failed"); } }), /finalization failed/);
    assert.deepEqual(readFileSync(path), bytes);
    let starts = 0;
    for (const field of ["sha", "matrixSource", "matrixAuthoritySha256", "matrixApprovalEvidence"] as const) {
      const drifted = { ...f.checkout, approvedReference: { ...f.checkout.approvedReference!,
        [field]: field === "sha" ? "c".repeat(40) : field === "matrixAuthoritySha256" ? "b".repeat(64) : "changed" } };
      assert.throws(() => withRepositoryReviewReservation({ reservation, rereadCheckout: () => drifted }, () => { starts++; }), /protected reread/);
      assert.equal(finalize({ ...reservation, checkout: drifted }), "mismatch");
      assert.deepEqual(readFileSync(path), bytes, "reference drift cannot rewrite reservation");
    }
    const { approvedReference: _reference, ...missingReference } = f.checkout;
    assert.throws(() => withRepositoryReviewReservation({ reservation, rereadCheckout: () => missingReference }, () => { starts++; }), /protected reread/);
    assert.equal(starts, 0, "changed or omitted reference starts zero work");
    assert.equal(withRepositoryReviewReservation({ reservation, rereadCheckout: () => f.checkout }, () => "admitted"), "admitted");
    assert.equal(finalize(), "finalized"); assert.equal(publications, 1); assert.equal(finalize(), "absent");
    const replacement = reserve(); const replacementBytes = readFileSync(path);
    assert.equal(finalize(), "mismatch"); assert.deepEqual(readFileSync(path), replacementBytes);
    assert.equal(finalize(replacement), "finalized");
    assert.equal(git(["rev-parse", "HEAD"], f.worktree), f.checkout.featureSha);
    assert.equal(existsSync(repositoryMutationLeasePath(f.worktree)), false);
    assert.equal(existsSync(repositoryMutationLeasePath(f.worktree, "implement")), false);
  } finally { f.cleanup(); }
});

test("review reservation serializes cross-process borrowers and owners", async () => {
  const moduleUrl = new URL("../deploy/repository-admission.ts", import.meta.url).href;
  for (const mode of ["borrower", "owner"] as const) {
    const f = reviewReservationFixture();
    try {
      let capability: string | undefined;
      if (mode === "borrower") {
        const acquired = acquireRepositoryMutationLease({ canonicalRepoKey: f.checkout.repoKey, canonicalRepoRoot: f.repo, worktreeRoot: f.worktree,
          expectedGitDir: f.checkout.repositoryGitDir, expectedGitCommonDir: f.checkout.repositoryGitCommonDir,
          deploymentId: "d-111111", deploymentDirectory: f.dir, runtime: "pi", team: "builder", mode: "orchestrator", ticket: "ALT-7" });
        assert.equal(acquired.status, "acquired"); if (acquired.status !== "acquired") assert.fail("parent missing");
        capability = acquired.lease.ownershipToken;
      }
      const script = `
        import { readFileSync, writeFileSync, existsSync } from 'node:fs';
        import { reserveRepositoryReview, registerRepositoryMutationBorrower, acquireRepositoryMutationLease } from ${JSON.stringify(moduleUrl)};
        const f = ${JSON.stringify({ dir: f.dir, repo: f.repo, worktree: f.worktree, checkout: f.checkout })};
        const kind = process.argv[1];
        writeFileSync(f.dir + '/' + kind + '.ready', 'ready');
        while (!existsSync(f.dir + '/go')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
        let accepted = false;
        try {
          if (kind === 'review') { reserveRepositoryReview({ checkout: f.checkout, deploymentId: 'd-222222', authorizationId: ${JSON.stringify(reviewAuthorization)}, rereadCheckout: () => f.checkout, dependencies: { isDeploymentRunning: () => true } }); accepted = true; }
          else {
            const options = { canonicalRepoKey: f.checkout.repoKey, canonicalRepoRoot: f.repo, worktreeRoot: f.worktree, expectedGitDir: f.checkout.repositoryGitDir, expectedGitCommonDir: f.checkout.repositoryGitCommonDir, deploymentId: 'd-333333', deploymentDirectory: f.dir, runtime: 'pi', team: 'builder', mode: 'implement', launchMode: 'background', ticket: 'ALT-7', branch: f.checkout.branch, parentDeploymentId: 'd-111111', capability: ${JSON.stringify(capability) ?? "undefined"}, timeoutSeconds: 60, dependencies: { isDeploymentRunning: () => true } };
            const result = ${mode === "borrower" ? "registerRepositoryMutationBorrower" : "acquireRepositoryMutationLease"}(options);
            accepted = result.status === 'registered' || result.status === 'acquired';
          }
        } catch (error) { if (!/Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s.test(error.message)) throw error; }
        process.stdout.write(JSON.stringify({ accepted }) + '\\n');
      `;
      const attempts = ["review", "builder"].map((kind) => new Promise<boolean>((accept, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, kind], {
          cwd: process.cwd(), env: { PATH: process.env["PATH"], HOME: f.dir }, stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = ""; let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; }); child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
        child.on("error", reject); child.on("close", (code) => {
          if (code !== 0) reject(new Error(`reservation contender exited ${code}: ${stderr}`));
          else { try { accept((JSON.parse(stdout) as { accepted: boolean }).accepted); } catch (error) { reject(error); } }
        });
      }));
      const deadline = Date.now() + 15_000;
      while (!["review", "builder"].every((kind) => existsSync(join(f.dir, `${kind}.ready`)))) {
        if (Date.now() > deadline) throw new Error("reservation contenders did not become ready");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      writeFileSync(join(f.dir, "go"), "go");
      const results = await Promise.all(attempts);
      assert.equal(results.filter(Boolean).length, 1, `${mode}: reservation and mutation admission cannot both win`);
      if (mode === "borrower") assert.equal(inspectRepositoryMutationLease(f.repo, { worktreeRoot: f.worktree, getProcessFingerprint: readProcessFingerprint }).state, "live");
    } finally { f.cleanup(); }
  }
});

test("PAP-264 opaque historical runtimes stay readable and cannot authorize direct takeover", () => {
  const root = fixture("historical-runtime"); const old = fingerprint(43900); const next = fingerprint(43901);
  try {
    const seeded = acquire(root, old); assert.equal(seeded.status, "acquired");
    const path = repositoryMutationLeasePath(root);
    const original = JSON.parse(readFileSync(path, "utf8"));
    for (const runtime of ["claude", "droid", "historical-runtime-not-selected"]) {
      const bytes = Buffer.from(JSON.stringify({ ...original, runtime })); writeFileSync(path, bytes);
      assert.equal(inspectRepositoryMutationLease(root, dependencies()).lease?.runtime, runtime);
      for (const force of [false, true]) {
        const result = acquire(root, next, { force, deps: dependencies(next) });
        assert.equal(result.status, "rejected"); assert.deepEqual(readFileSync(path), bytes);
        assert.ok(result.diagnostic.length <= 2000); assert.doesNotMatch(result.diagnostic, /historical-runtime-not-selected|test-boot-id/);
      }
      const inspected = inspectRepositoryMutationLease(root, dependencies());
      assert.equal(quarantineRepositoryMutationLease({ canonicalRepoKey: "fixture", canonicalRepoRoot: root, expectedEvidenceIdentity: inspected.evidenceIdentity!, dependencies: dependencies() }).status, "rejected");
      assert.deepEqual(readFileSync(path), bytes);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("repository access classification is deterministic and requirements need no Git or lease operation", () => {
  assert.equal(classifyRepositoryAccess("requirements", "analyze"), "read-only");
  assert.equal(classifyRepositoryAccess("requirements/reviewer", "review"), "read-only");
  assert.equal(classifyRepositoryAccess("builder", "orchestrator"), "exclusive-builder");
  assert.equal(classifyRepositoryAccess("builder/team-manager", "implement"), "exclusive-builder");
  assert.equal(classifyRepositoryAccess("maintenance", "fix"), "non-locking");
  assert.equal(classifyRepositoryAccess("requirements-helper", "analyze"), "non-locking");
});

test("snapshot capture preserves porcelain-v2 NUL bytes for rename and odd or long paths", () => {
  const root = fixture("snapshot-odd-paths");
  const odd = "space tab\tline\nbreak.ts";
  const renamed = "renamed target\n.ts";
  const source = "source\told.ts";
  const longPath = `${"long-".repeat(230)}.ts`;
  const raw = Buffer.concat([
    Buffer.from(`1 .M N... 100644 100644 100644 ${"1".repeat(40)} ${"1".repeat(40)} ${odd}\0`),
    Buffer.from(`2 R. N... 100644 100644 100644 ${"2".repeat(40)} ${"2".repeat(40)} R100 ${renamed}\0${source}\0`),
    Buffer.from(`? ${longPath}\0`),
  ]);
  try {
    const result = captureRepositoryGitSnapshot(root, (args) => {
      if (args[0] === "symbolic-ref") return "feature/PAP-191-odd-paths\n";
      if (args[0] === "rev-parse") return `${"f".repeat(40)}\n`;
      if (args[0] === "status") return raw;
      throw new Error("unexpected command");
    });
    assert.deepEqual(result.statusEntries?.map((entry) => [entry.path, entry.sourcePath]), [[odd, undefined], [renamed, source], [longPath, undefined]]);
    assert.deepEqual(Buffer.from(result.statusPorcelainV2Base64!, "base64"), raw);
    assert.equal(result.statusRecordCount, 3);
    assert.equal(result.statusSummary.length, MAX_GIT_STATUS_SUMMARY_CHARS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Git snapshot captures bounded staged, unstaged, and untracked evidence with read-only commands", () => {
  const calls: readonly string[][] = [];
  const mutableCalls = calls as string[][];
  const outputs = new Map<string, string>([
    ["symbolic-ref --quiet --short HEAD", "feature/PAP-174\n"],
    ["rev-parse HEAD", `${"b".repeat(40)}\n`],
    ["status --porcelain=v2 --untracked-files=all -z", `1 M. N... 100644 100644 100644 ${"a".repeat(40)} ${"a".repeat(40)} staged.ts\u00001 .M N... 100644 100644 100644 ${"b".repeat(40)} ${"b".repeat(40)} unstaged.ts\u0000? untracked.ts\u00002 R. N... 100644 100644 100644 ${"c".repeat(40)} ${"c".repeat(40)} R100 renamed.ts\u0000old.ts\u0000`],
  ]);
  const result = captureRepositoryGitSnapshot("/tmp/repository", (args) => {
    mutableCalls.push([...args]);
    const value = outputs.get(args.join(" "));
    if (value === undefined) throw new Error(`unexpected command: ${args.join(" ")}`);
    return value;
  });
  assert.deepEqual({ staged: result.stagedCount, unstaged: result.unstagedCount, untracked: result.untrackedCount, dirty: result.dirty }, { staged: 2, unstaged: 1, untracked: 1, dirty: true });
  assert.ok(result.statusSummary.length <= 1_024);
  assert.equal(result.statusRecordCount, 4);
  assert.equal(result.statusEntries?.[3]?.sourcePath, "old.ts");
  assert.match(result.digestSha256 ?? "", /^[0-9a-f]{64}$/);
  assert.equal(Buffer.from(result.statusPorcelainV2Base64 ?? "", "base64").includes(0), true);
  assert.deepEqual(calls.map((args) => args[0]), ["symbolic-ref", "rev-parse", "status"]);
  const prohibited = /^(stash|commit|reset|clean|restore|checkout|branch|worktree)$/;
  assert.equal(calls.some((args) => prohibited.test(args[0] ?? "")), false);
});

test("admission captures authoritative post-plan status inside ownership critical section", () => {
  const root = fixture("authoritative-reread");
  const owner = fingerprint(40501);
  const finalHead = "c".repeat(40);
  const deps: RepositoryAdmissionDependencies = {
    ...dependencies(owner),
    runGit: (args) => {
      if (args[0] === "symbolic-ref") return "feature/drifted\n";
      if (args[0] === "rev-parse") return `${finalHead}\n`;
      if (args[0] === "status") return "? arrived-after-plan.txt\0";
      throw new Error(`unexpected Git command: ${args.join(" ")}`);
    },
  };
  try {
    const background = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      deploymentId: "d-background-drift",
      deploymentDirectory: join(root, "background"),
      runtime: "pi",
      mode: "implement",
      launchMode: "background",
      team: "builder",
      pid: owner.pid,
      processFingerprint: owner,
      dependencies: deps,
    });
    assert.equal(background.status, "rejected");
    assert.equal(background.evidenceState, "dirty-background");
    assert.match(background.diagnostic, /branch=feature\/drifted/);
    assert.ok(background.diagnostic.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS);
    assert.equal(existsSync(repositoryMutationLeasePath(root)), false);

    const foreground = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      deploymentId: "d-foreground-drift",
      deploymentDirectory: join(root, "foreground"),
      runtime: "pi",
      mode: "implement",
      launchMode: "foreground",
      team: "builder",
      pid: owner.pid,
      processFingerprint: owner,
      dependencies: deps,
    });
    assert.equal(foreground.status, "acquired");
    if (foreground.status === "acquired") {
      assert.deepEqual({
        branch: foreground.lease.preLaunchGitSnapshot.branch,
        head: foreground.lease.preLaunchGitSnapshot.head,
        stagedCount: foreground.lease.preLaunchGitSnapshot.stagedCount,
        unstagedCount: foreground.lease.preLaunchGitSnapshot.unstagedCount,
        untrackedCount: foreground.lease.preLaunchGitSnapshot.untrackedCount,
        dirty: foreground.lease.preLaunchGitSnapshot.dirty,
      }, {
        branch: "feature/drifted",
        head: finalHead,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 1,
        dirty: true,
      });
      assert.equal(foreground.lease.preLaunchGitSnapshot.statusEntries?.[0]?.path, "arrived-after-plan.txt");
      assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: root, ownershipToken: foreground.lease.ownershipToken }).status, "released");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("50 simultaneous cross-process PPA contenders yield exactly one owner while different roots remain independent", async () => {
  const root = fixture("concurrency");
  const otherRoot = fixture("independent");
  const moduleUrl = new URL("../deploy/repository-admission.ts", import.meta.url).href;
  const childScript = `
    import { acquireRepositoryMutationLease } from ${JSON.stringify(moduleUrl)};
    const root = process.argv[1];
    const index = Number(process.argv[2]);
    const result = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      deploymentId: "d-contender-" + index,
      deploymentDirectory: root + "/deployment-" + index,
      runtime: "pi",
      mode: "implement",
      ownershipToken: "contender-" + index,
      gitSnapshot: ${JSON.stringify(snapshot)},
    });
    process.stdout.write(JSON.stringify({ status: result.status, evidenceState: result.evidenceState }) + "\\n");
    // Keep the winner alive long enough for all 50 tsx processes to finish startup
    // even while the full test suite is saturating the host.
    if (result.status === "acquired") setTimeout(() => {}, 10000);
  `;
  try {
    const attempts = await Promise.all(Array.from({ length: 50 }, (_, index) => new Promise<{ status: string; evidenceState: string }>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript, root, String(index)], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.on("error", rejectPromise);
      child.on("close", (code) => {
        if (code !== 0) rejectPromise(new Error(`contender ${index} exited ${code}: ${stderr}`));
        else {
          try { resolvePromise(JSON.parse(stdout.trim()) as { status: string; evidenceState: string }); }
          catch (error) { rejectPromise(new Error(`contender ${index} returned invalid output ${JSON.stringify(stdout)}: ${String(error)}`)); }
        }
      });
    })));
    assert.equal(attempts.filter((attempt) => attempt.status === "acquired").length, 1);
    assert.equal(attempts.filter((attempt) => attempt.status === "rejected" && attempt.evidenceState === "live").length, 49);
    const independent = acquire(otherRoot, fingerprint(41002));
    assert.equal(independent.status, "acquired");
    assert.notEqual(repositoryMutationLeasePath(root), repositoryMutationLeasePath(otherRoot));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(otherRoot, { recursive: true, force: true });
  }
});

test("PID reuse is stale, force preserves exact bytes, and lease mode is 0600", () => {
  const root = fixture("pid-reuse");
  const original = fingerprint(42001, "old-start");
  try {
    const first = acquire(root, original, { token: "original-token" });
    assert.equal(first.status, "acquired");
    const leasePath = repositoryMutationLeasePath(root);
    const exactBytes = readFileSync(leasePath);
    const reused = fingerprint(original.pid, "new-start");
    const staleDeps = dependencies(reused);
    const inspection = inspectRepositoryMutationLease(root, staleDeps);
    assert.equal(inspection.state, "stale");
    const rejected = acquire(root, reused, { deps: staleDeps });
    assert.equal(rejected.status, "rejected");
    const recovered = acquire(root, reused, { force: true, token: "replacement-token", deps: staleDeps });
    assert.equal(recovered.status, "rejected");
    assert.deepEqual(readFileSync(leasePath), exactBytes);
    assert.equal(readdirSync(join(root, ".git")).some((name) => name.includes("quarantine")), false);
    assert.equal(statSync(leasePath).mode & 0o777, 0o600);
    assert.ok(statSync(leasePath).size <= MAX_REPOSITORY_LEASE_BYTES);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed, oversized, and root-conflicting evidence reject even with force", () => {
  for (const evidenceCase of ["malformed", "oversized", "root-conflicting"] as const) {
    const root = fixture(evidenceCase);
    const leasePath = repositoryMutationLeasePath(root);
    const owner = fingerprint(43000 + evidenceCase.length);
    const replacement = fingerprint(53000 + evidenceCase.length);
    try {
      let bytes: Buffer;
      if (evidenceCase === "malformed") bytes = Buffer.from("{ definitely-not-json\n");
      else if (evidenceCase === "oversized") bytes = Buffer.alloc(MAX_REPOSITORY_LEASE_BYTES + 1, 0x78);
      else {
        const seeded = acquire(root, owner, { token: "wrong-root-token" });
        assert.equal(seeded.status, "acquired");
        const value = JSON.parse(readFileSync(leasePath, "utf8")) as Record<string, unknown>;
        value["canonicalRepoRoot"] = `${root}-other`;
        bytes = Buffer.from(`${JSON.stringify(value)}\n`);
      }
      writeFileSync(leasePath, bytes);
      const replacementDeps = dependencies(replacement);
      const rejected = acquire(root, replacement, { deps: replacementDeps });
      assert.equal(rejected.status, "rejected");
      assert.equal(rejected.evidenceState, evidenceCase);
      assert.deepEqual(readFileSync(leasePath), bytes);
      const recovered = acquire(root, replacement, { force: true, token: "recovered", deps: replacementDeps });
      assert.equal(recovered.status, "rejected");
      assert.deepEqual(readFileSync(leasePath), bytes);
      assert.match(recovered.diagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.ok(recovered.diagnostic.length <= 2000);
      assert.doesNotMatch(recovered.diagnostic, /definitely-not-json|wrong-root-token|test-boot-id/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("abrupt owner death releases the advisory mutex without clearing unresolved custody", { timeout: 15_000 }, async () => {
  const root = fixture("abrupt-mutex-owner");
  const leasePath = repositoryMutationLeasePath(root);
  const mutexPath = join(root, ".git", "pa-repository-mutation.lease.lock");
  const moduleUrl = new URL("../deploy/repository-admission.ts", import.meta.url).href;
  writeFileSync(leasePath, "{ malformed before abrupt recovery\n");
  const childScript = `
    import { acquireRepositoryMutationLease } from ${JSON.stringify(moduleUrl)};
    acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: ${JSON.stringify(root)},
      deploymentId: "d-abrupt",
      deploymentDirectory: ${JSON.stringify(join(root, "deployment"))},
      runtime: "pi",
      mode: "implement",
      force: true,
      dependencies: { runGit: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100000); return ""; } },
    });
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], { stdio: "ignore" });
  try {
    const deadline = Date.now() + 10_000;
    let held = false;
    while (Date.now() < deadline && !held) {
      if (existsSync(mutexPath)) {
        try { execFileSync("flock", ["--nonblock", mutexPath, "true"], { stdio: "ignore" }); }
        catch { held = true; }
      }
      if (!held) await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    assert.equal(held, true, "child never acquired the advisory mutex");
    child.kill("SIGKILL");
    await new Promise<void>((resolvePromise) => child.once("close", () => resolvePromise()));

    const owner = fingerprint(43500);
    const recovered = acquire(root, owner, { force: true, token: "post-crash-owner", deps: dependencies(owner) });
    assert.equal(recovered.status, "rejected");
    assert.equal(readFileSync(leasePath, "utf8"), "{ malformed before abrupt recovery\n");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("an orphaned mutex file cannot block inspection or launder stale custody", () => {
  const root = fixture("orphaned-mutex");
  const oldOwner = fingerprint(43501);
  const replacement = fingerprint(43502);
  try {
    assert.equal(acquire(root, oldOwner, { token: "old-owner" }).status, "acquired");
    writeFileSync(join(root, ".git", "pa-repository-mutation.lease.lock"), "orphaned-owner-bytes\n", { mode: 0o600 });
    const staleDeps = dependencies(replacement);
    assert.equal(inspectRepositoryMutationLease(root, staleDeps).state, "stale");
    const recovered = acquire(root, replacement, { force: true, token: "replacement", deps: staleDeps });
    assert.equal(recovered.status, "rejected");
    assert.equal(readFileSync(join(root, ".git", "pa-repository-mutation.lease.lock"), "utf8"), "orphaned-owner-bytes\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("safe manual quarantine rejects replacement and verified-live races", () => {
  const root = fixture("quarantine-race");
  const oldOwner = fingerprint(43601);
  const liveReplacement = fingerprint(43602);
  try {
    assert.equal(acquire(root, oldOwner, { token: "old-owner" }).status, "acquired");
    const staleInspection = inspectRepositoryMutationLease(root, dependencies(liveReplacement));
    assert.equal(staleInspection.state, "stale");
    assert.ok(staleInspection.evidenceIdentity);

    const leasePath = repositoryMutationLeasePath(root);
    const replacementLease = JSON.parse(readFileSync(leasePath, "utf8")) as Record<string, unknown>;
    replacementLease["ownershipToken"] = "live-replacement";
    replacementLease["deploymentId"] = "d-live-replacement";
    replacementLease["processFingerprint"] = liveReplacement;
    writeFileSync(leasePath, `${JSON.stringify(replacementLease)}\n`);
    const liveResult = quarantineRepositoryMutationLease({
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      expectedEvidenceIdentity: staleInspection.evidenceIdentity!,
      dependencies: dependencies(liveReplacement),
    });
    assert.equal(liveResult.status, "rejected");
    if (liveResult.status === "rejected") assert.equal(liveResult.evidenceState, "live");
    assert.equal((JSON.parse(readFileSync(leasePath, "utf8")) as Record<string, unknown>)["ownershipToken"], "live-replacement");

    writeFileSync(leasePath, "{ replacement-malformed\n");
    const mismatch = quarantineRepositoryMutationLease({
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      expectedEvidenceIdentity: staleInspection.evidenceIdentity!,
      dependencies: dependencies(),
    });
    assert.equal(mismatch.status, "rejected");
    if (mismatch.status === "rejected") assert.equal(mismatch.evidenceState, "malformed");
    assert.equal(readFileSync(leasePath, "utf8"), "{ replacement-malformed\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retained OPA manual quarantine uses the mutex and a unique no-clobber destination", () => {
  const root = fixture("quarantine-no-clobber");
  const owner = fingerprint(43701);
  try {
    assert.equal(acquireRepositoryMutationLease({ canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-opa", deploymentDirectory: join(root, "deployment"),
      runtime: "pi", mode: "implement", pid: owner.pid, processFingerprint: owner, ownershipToken: "stale-owner", gitSnapshot: snapshot, dependencies: dependencies(owner) }).status, "acquired");
    const leasePath = repositoryMutationLeasePath(root);
    const previous = JSON.parse(readFileSync(leasePath, "utf8"));
    writeFileSync(leasePath, JSON.stringify({ ...previous, runtime: "opencode", binary: "opa" }));
    const inspection = inspectRepositoryMutationLease(root, dependencies());
    assert.ok(inspection.evidenceIdentity);
    const collision = `${leasePath}.quarantine.2026-09-05T13-00-00-000Z.manual-token`;
    writeFileSync(collision, "preserve existing quarantine\n");
    const result = quarantineRepositoryMutationLease({
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      expectedEvidenceIdentity: inspection.evidenceIdentity!,
      dependencies: {
        ...dependencies(),
        createToken: () => "manual-token",
      },
    });
    assert.equal(result.status, "quarantined");
    if (result.status === "quarantined") assert.equal(result.quarantinePath, `${collision}-1`);
    assert.equal(readFileSync(collision, "utf8"), "preserve existing quarantine\n");
    assert.equal(existsSync(leasePath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verified process evidence is authoritative even when schema is malformed and force never quarantines it", () => {
  const root = fixture("malformed-live");
  const owner = fingerprint(44001);
  const leasePath = repositoryMutationLeasePath(root);
  try {
    writeFileSync(leasePath, JSON.stringify({ deploymentId: "d-live", runtime: "pi", mode: "implement", processFingerprint: owner }));
    const liveDeps = dependencies(owner);
    const result = acquire(root, owner, { force: true, deps: liveDeps });
    assert.equal(result.status, "rejected");
    assert.equal(result.evidenceState, "live");
    assert.equal(readdirSync(join(root, ".git")).some((name) => name.includes("quarantine")), false);
    assert.doesNotMatch(result.diagnostic, /--force|manual quarantine|\bmv\b/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("transfer and release are atomic, token-owned, and preserve replacement ownership", () => {
  const root = fixture("token");
  const owner = fingerprint(45001);
  const supervisor = fingerprint(45002);
  try {
    const first = acquire(root, owner, { token: "owner-token" });
    assert.equal(first.status, "acquired");
    const changedSnapshot = Object.freeze({ ...snapshot, branch: "feature/changed", head: "b".repeat(40) });
    assert.deepEqual(updateRepositoryMutationLeaseGitSnapshot({ canonicalRepoRoot: root, ownershipToken: "intruder", gitSnapshot: changedSnapshot }), { status: "token-mismatch" });
    const updated = updateRepositoryMutationLeaseGitSnapshot({ canonicalRepoRoot: root, ownershipToken: "owner-token", gitSnapshot: changedSnapshot });
    assert.equal(updated.status, "updated");
    if (updated.status === "updated") {
      assert.equal(repositoryGitSnapshotsEqual(updated.lease!.preLaunchGitSnapshot, snapshot), true);
      assert.equal(repositoryGitSnapshotsEqual(updated.lease!.authorityGitSnapshot!, changedSnapshot), true);
      assert.deepEqual(updated.lease!.processFingerprint, owner);
    }
    assert.deepEqual(transferRepositoryMutationLease({ canonicalRepoRoot: root, ownershipToken: "intruder", nextProcessFingerprint: supervisor, dependencies: dependencies(supervisor) }), { status: "token-mismatch" });
    const transferred = transferRepositoryMutationLease({ canonicalRepoRoot: root, ownershipToken: "owner-token", nextProcessFingerprint: supervisor, dependencies: dependencies(supervisor) });
    assert.equal(transferred.status, "transferred");
    if (transferred.status === "transferred") assert.deepEqual(transferred.lease?.processFingerprint, supervisor);
    assert.deepEqual(releaseRepositoryMutationLease({ canonicalRepoRoot: root, ownershipToken: "old-launcher-token" }), { status: "token-mismatch" });
    assert.ok(statSync(repositoryMutationLeasePath(root)).isFile());
    assert.deepEqual(releaseRepositoryMutationLease({ canonicalRepoRoot: root, ownershipToken: "owner-token" }), { status: "released" });
    const replacement = acquire(root, owner, { token: "replacement-token" });
    assert.equal(replacement.status, "acquired");
    assert.deepEqual(releaseRepositoryMutationLease({ canonicalRepoRoot: root, ownershipToken: "owner-token" }), { status: "token-mismatch" });
    assert.ok(statSync(repositoryMutationLeasePath(root)).isFile());
    assert.deepEqual(releaseRepositoryMutationLease({ canonicalRepoRoot: root, ownershipToken: "replacement-token" }), { status: "released" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("authenticated direct child registration is separate, bounded, mode 0600, and launch-failure rollback preserves parent bytes", () => {
  const root = fixture("borrow-register");
  const parent = fingerprint(45501);
  const child = fingerprint(45502);
  const deps = familyDependencies([parent, child]);
  try {
    const parentLease = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      deploymentId: "d-parent",
      deploymentDirectory: join(root, "parent"),
      runtime: "pi",
      mode: "orchestrator",
      pid: parent.pid,
      processFingerprint: parent,
      ownershipToken: "private-parent-capability",
      gitSnapshot: snapshot,
      dependencies: deps,
    });
    assert.equal(parentLease.status, "acquired");
    const leaseBytes = readFileSync(repositoryMutationLeasePath(root));
    const registration = registerRepositoryMutationBorrower({
      capability: "private-parent-capability",
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      parentDeploymentId: "d-parent",
      deploymentId: "d-child",
      deploymentDirectory: join(root, "child"),
      runtime: "pi",
      team: "builder",
      mode: "implement",
      launchMode: "background",
      ticket: "PAP-191",
      branch: snapshot.branch,
      timeoutSeconds: 60,
      pid: child.pid,
      processFingerprint: child,
      gitSnapshot: snapshot,
      dependencies: deps,
    });
    assert.equal(registration.status, "registered");
    if (registration.status !== "registered") return;
    const borrowerPath = repositoryMutationBorrowerPath(root);
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), leaseBytes);
    assert.equal(statSync(borrowerPath).mode & 0o777, 0o600);
    assert.ok(statSync(borrowerPath).size <= MAX_REPOSITORY_BORROWER_BYTES);
    assert.doesNotMatch(readFileSync(borrowerPath, "utf8"), /private-parent-capability/);
    assert.equal(inspectRepositoryMutationBorrower(root, deps).state, "live");
    assert.deepEqual(releaseRepositoryMutationBorrower({ canonicalRepoRoot: root, borrowerToken: "wrong" }), { status: "token-mismatch" });
    const borrowerBytes = readFileSync(borrowerPath);
    for (const expectedProcessFingerprint of [child, readProcessFingerprint(process.pid)!]) {
      assert.equal(releaseRepositoryMutationBorrower({ canonicalRepoRoot: root, borrowerToken: registration.borrower.borrowerToken, expectedProcessFingerprint }).status, "invalid-evidence");
      assert.deepEqual(readFileSync(borrowerPath), borrowerBytes, "rollback cannot erase transferred or foreign-process custody");
    }
    assert.equal(releaseRepositoryMutationBorrower({ canonicalRepoRoot: root, borrowerToken: registration.borrower.borrowerToken }).status, "released");
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), leaseBytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("transition reconciliation is all or nothing", () => {
  for (const failAfterReplacement of [false, true]) {
    const fixture = transitionFixture(failAfterReplacement ? "rollback" : "success");
    const parent = fingerprint(failAfterReplacement ? 45504 : 45503);
    const child = fingerprint(failAfterReplacement ? 45506 : 45505);
    const deps: RepositoryAdmissionDependencies = {
      ...familyDependencies([parent, child]),
      runGit: (args, cwd, options) => execFileSync("git", [...args], {
        cwd,
        env: options?.repositoryGitDir && options.repositoryGitCommonDir
          ? { ...process.env, GIT_DIR: options.repositoryGitDir, GIT_COMMON_DIR: options.repositoryGitCommonDir, GIT_WORK_TREE: cwd }
          : process.env,
      }),
      ...(failAfterReplacement ? { afterParentSnapshotReplacement: () => { throw new Error("injected publication failure"); } } : {}),
    };
    try {
      const initial = captureRepositoryGitSnapshot(fixture.root);
      const acquired = acquireRepositoryMutationLease({
        canonicalRepoKey: "fixture", canonicalRepoRoot: fixture.root,
        expectedGitDir: fixture.gitDir, expectedGitCommonDir: fixture.gitCommonDir,
        deploymentId: "d-parent", deploymentDirectory: join(fixture.root, "parent"), runtime: "pi",
        team: "builder", mode: "orchestrator", launchMode: "foreground", ticket: "PAP-198",
        pid: parent.pid, processFingerprint: parent, ownershipToken: "transition-capability",
        gitSnapshot: initial, branchTransitionPolicy: transitionPolicy, dependencies: deps,
      });
      assert.equal(acquired.status, "acquired");
      if (acquired.status !== "acquired") continue;
      assert.equal(acquired.lease.initialDevelopRemoteHead, initial.head);
      const parentPath = repositoryMutationLeasePath(fixture.root);
      const before = readFileSync(parentPath);
      git(["checkout", "-b", "feature/PAP-198-atomic"], fixture.root);
      const current = captureRepositoryGitSnapshot(fixture.root);
      const registration = registerRepositoryMutationBorrower({
        capability: "transition-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: fixture.root,
        expectedGitDir: fixture.gitDir, expectedGitCommonDir: fixture.gitCommonDir,
        parentDeploymentId: "d-parent", deploymentId: "d-child", deploymentDirectory: join(fixture.root, "child"),
        runtime: "pi", team: "builder", mode: "implement", launchMode: "background", ticket: "PAP-198",
        branch: current.branch, timeoutSeconds: 60, pid: child.pid, processFingerprint: child,
        expectedGitSnapshot: current, gitSnapshot: current, branchTransitionPolicy: transitionPolicy, dependencies: deps,
      });
      if (failAfterReplacement) {
        assert.equal(registration.status, "rejected");
        assert.deepEqual(readFileSync(parentPath), before);
        assert.equal(existsSync(repositoryMutationBorrowerPath(fixture.root)), false);
      } else {
        assert.equal(registration.status, "registered");
        if (registration.status !== "registered") continue;
        const reconciled = inspectRepositoryMutationLease(fixture.root, deps).lease;
        assert.equal(reconciled?.branchTransitioned, true);
        assert.equal(repositoryGitSnapshotsEqual(reconciled!.preLaunchGitSnapshot, initial), true);
        assert.equal(repositoryGitSnapshotsEqual(reconciled!.authorityGitSnapshot!, current), true);
        assert.equal(repositoryGitSnapshotsEqual(registration.borrower.launchGitSnapshot, current), true);
        assert.notDeepEqual(readFileSync(parentPath), before);
        assert.equal(statSync(parentPath).mode & 0o777, 0o600);
        assert.equal(statSync(repositoryMutationBorrowerPath(fixture.root)).mode & 0o777, 0o600);
        assert.equal(releaseRepositoryMutationBorrower({
          canonicalRepoRoot: fixture.root,
          borrowerToken: registration.borrower.borrowerToken,
        }).status, "released");
        git(["checkout", "-b", "feature/PAP-198-second-transition"], fixture.root);
        const secondSnapshot = captureRepositoryGitSnapshot(fixture.root);
        const onceReconciledBytes = readFileSync(parentPath);
        const repeated = registerRepositoryMutationBorrower({
          capability: "transition-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: fixture.root,
          expectedGitDir: fixture.gitDir, expectedGitCommonDir: fixture.gitCommonDir,
          parentDeploymentId: "d-parent", deploymentId: "d-second", deploymentDirectory: join(fixture.root, "second"),
          runtime: "pi", team: "builder", mode: "implement", launchMode: "background", ticket: "PAP-198",
          branch: secondSnapshot.branch, timeoutSeconds: 60, pid: child.pid, processFingerprint: child,
          expectedGitSnapshot: secondSnapshot, gitSnapshot: secondSnapshot, branchTransitionPolicy: transitionPolicy, dependencies: deps,
        });
        assert.equal(repeated.status, "rejected");
        if (repeated.status === "rejected") assert.equal(repeated.category, "branch-transition");
        assert.deepEqual(readFileSync(parentPath), onceReconciledBytes);
        assert.equal(existsSync(repositoryMutationBorrowerPath(fixture.root)), false);
      }
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("ineligible orchestrator branch transitions fail closed", () => {
  const cases = [
    { name: "dirty-develop", dirtyInitial: true },
    { name: "unsynchronized-develop", unsynchronized: true },
    { name: "post-launch-origin-drift", postLaunchRemoteDrift: true },
    { name: "dirty-current", dirtyCurrent: true },
    { name: "immutable-dual-pattern-disagreement", immutablePatternDisagreement: true },
    { name: "stale-policy-evidence", mismatchedPolicy: true },
    { name: "wrong-ticket", wrongTicket: true },
    { name: "unrelated-branch", unrelatedBranch: true },
    { name: "stale-immediate-snapshot", staleExpected: true },
    { name: "git-directory-drift", driftGitDirectory: true },
  ] as const;
  for (const [index, item] of cases.entries()) {
    const fixture = transitionFixture(item.name);
    const parent = fingerprint(45521 + index * 2);
    const child = fingerprint(45522 + index * 2);
    let remoteDevelopReads = 0;
    const deps: RepositoryAdmissionDependencies = {
      ...familyDependencies([parent, child]),
      runGit: (args, cwd) => {
        if (args[0] === "rev-parse" && args[1] === "--verify") {
          remoteDevelopReads += 1;
          if (item.unsynchronized || (item.postLaunchRemoteDrift && remoteDevelopReads > 1)) return `${"f".repeat(40)}\n`;
        }
        return execFileSync("git", [...args], { cwd });
      },
    };
    try {
      if (item.dirtyInitial) writeFileSync(join(fixture.root, "dirty-develop.txt"), "dirty\n");
      const initial = captureRepositoryGitSnapshot(fixture.root);
      const parentPolicy = item.immutablePatternDisagreement
        ? { ...transitionPolicy, ticketFeatureBranchPattern: "change/<ticket>-<topic>" }
        : transitionPolicy;
      const acquired = acquireRepositoryMutationLease({
        canonicalRepoKey: "fixture", canonicalRepoRoot: fixture.root,
        expectedGitDir: fixture.gitDir, expectedGitCommonDir: fixture.gitCommonDir,
        deploymentId: "d-parent", deploymentDirectory: join(fixture.root, "parent"), runtime: "pi",
        team: "builder", mode: "orchestrator", launchMode: "foreground", ticket: "PAP-198",
        pid: parent.pid, processFingerprint: parent, ownershipToken: "reject-capability",
        gitSnapshot: initial, branchTransitionPolicy: parentPolicy, dependencies: deps,
      });
      assert.equal(acquired.status, "acquired", item.name);
      if (acquired.status !== "acquired") continue;
      if (item.dirtyInitial) rmSync(join(fixture.root, "dirty-develop.txt"));
      const branch = item.unrelatedBranch ? "feature/PAP-999-unrelated" : `feature/PAP-198-${item.name}`;
      git(["checkout", "-b", branch], fixture.root);
      if (item.dirtyCurrent) writeFileSync(join(fixture.root, "dirty-current.txt"), "dirty\n");
      const current = captureRepositoryGitSnapshot(fixture.root);
      const before = readFileSync(repositoryMutationLeasePath(fixture.root));
      const childPolicy = item.mismatchedPolicy
        ? { ...parentPolicy, ticketFeatureBranchPattern: "release/<ticket>-<topic>" }
        : parentPolicy;
      const expected = item.staleExpected ? { ...current, head: "e".repeat(40) } : current;
      const rejected = registerRepositoryMutationBorrower({
        capability: "reject-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: fixture.root,
        expectedGitDir: item.driftGitDirectory ? fixture.root : fixture.gitDir,
        expectedGitCommonDir: fixture.gitCommonDir,
        parentDeploymentId: "d-parent", deploymentId: "d-child", deploymentDirectory: join(fixture.root, "child"),
        runtime: "pi", team: "builder", mode: "implement", launchMode: "background",
        ticket: item.wrongTicket ? "PAP-999" : "PAP-198",
        branch: current.branch, timeoutSeconds: 60, pid: child.pid, processFingerprint: child,
        expectedGitSnapshot: expected, gitSnapshot: current, branchTransitionPolicy: childPolicy, dependencies: deps,
      });
      assert.equal(rejected.status, "rejected", item.name);
      if (rejected.status === "rejected") {
        assert.match(rejected.diagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s, item.name);
        assert.ok(rejected.diagnostic.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS, item.name);
      }
      assert.deepEqual(readFileSync(repositoryMutationLeasePath(fixture.root)), before, item.name);
      assert.equal(existsSync(repositoryMutationBorrowerPath(fixture.root)), false, item.name);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("approval publisher accepts a post-setup dirty snapshot only for the authenticated live clean-launch parent", () => {
  const root = fixture("dirty-approval-after-clean-launch");
  const parent = fingerprint(45505);
  const deps = familyDependencies([parent]);
  const cleanLaunch = completeCleanSnapshot(root);
  const currentDirty = completeSnapshot(root);
  const parentDirectory = join(root, "parent");
  try {
    const acquired = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-parent", deploymentDirectory: parentDirectory,
      runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", pid: parent.pid,
      processFingerprint: parent, ownershipToken: "publisher-parent-capability", gitSnapshot: cleanLaunch, dependencies: deps,
    });
    assert.equal(acquired.status, "acquired");
    if (acquired.status !== "acquired") return;
    const parentBytes = readFileSync(repositoryMutationLeasePath(root));
    const inspection = inspectRepositoryMutationLease(root, deps);
    assert.equal(repositoryGitSnapshotsEqual(inspection.lease!.preLaunchGitSnapshot, currentDirty), false);
    const approval: RepositoryDirtyBorrowApproval = {
      schemaVersion: 1,
      receiptId: "publisher-receipt-id",
      approvalReference: "publisher-tool-call-reference",
      approvedAt: "2026-09-11T13:00:00.000Z",
      action: "preserve-and-continue",
      parentDeploymentId: "d-parent",
      parentDeploymentDirectory: parentDirectory,
      parentProcessFingerprint: parent,
      parentLeaseEvidenceIdentity: inspection.evidenceIdentity!,
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      ticket: "PAP-191",
      branch: currentDirty.branch,
      snapshot: currentDirty,
      classifications: [{ path: "ticket-work.ts", classification: "active-ticket-produced" }],
      plannedNewPaths: [],
    };
    assert.throws(
      () => publishRepositoryDirtyBorrowApproval({ ...approval, parentProcessFingerprint: fingerprint(parent.pid, "unverified") }, deps),
      /parent owner identity is not process-verified and registry-running/,
    );
    assert.equal(existsSync(repositoryDirtyBorrowApprovalPath(parentDirectory)), false);

    const approvalPath = publishRepositoryDirtyBorrowApproval(approval, deps);
    assert.equal(approvalPath, repositoryDirtyBorrowApprovalPath(parentDirectory));
    assert.equal(existsSync(approvalPath), true);
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), parentBytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("classified dirty receipt is private, consume-once, scope-bound, and leaves parent bytes unchanged", () => {
  const root = fixture("dirty-receipt");
  const parent = fingerprint(45511);
  const child = fingerprint(45512);
  const deps = familyDependencies([parent, child]);
  const dirty = completeSnapshot(root);
  const parentDirectory = join(root, "parent");
  try {
    const acquired = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-parent", deploymentDirectory: parentDirectory,
      runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", pid: parent.pid, processFingerprint: parent,
      ownershipToken: "dirty-parent-capability", gitSnapshot: dirty, dependencies: deps,
    });
    assert.equal(acquired.status, "acquired");
    if (acquired.status !== "acquired") return;
    const leaseBytes = readFileSync(repositoryMutationLeasePath(root));
    const inspection = inspectRepositoryMutationLease(root, deps);
    assert.ok(inspection.evidenceIdentity);
    const approval: RepositoryDirtyBorrowApproval = {
      schemaVersion: 1,
      receiptId: "private-receipt-id",
      approvalReference: "private-tool-call-reference",
      approvedAt: "2026-09-11T13:00:00.000Z",
      action: "preserve-and-continue",
      parentDeploymentId: "d-parent",
      parentDeploymentDirectory: parentDirectory,
      parentProcessFingerprint: parent,
      parentLeaseEvidenceIdentity: inspection.evidenceIdentity!,
      canonicalRepoKey: "fixture",
      canonicalRepoRoot: root,
      ticket: "PAP-191",
      branch: dirty.branch,
      snapshot: dirty,
      classifications: [{ path: "ticket-work.ts", classification: "active-ticket-preserved" }],
      plannedNewPaths: ["new-approved.ts"],
    };
    const approvalPath = publishRepositoryDirtyBorrowApproval(approval, deps);
    assert.equal(approvalPath, repositoryDirtyBorrowApprovalPath(parentDirectory));
    assert.equal(statSync(approvalPath).mode & 0o777, 0o600);
    assert.ok(statSync(approvalPath).size <= MAX_REPOSITORY_DIRTY_APPROVAL_BYTES);
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), leaseBytes);

    const registered = registerRepositoryMutationBorrower({
      capability: "dirty-parent-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-child", deploymentDirectory: join(root, "child"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: dirty.branch, timeoutSeconds: 60,
      pid: child.pid, processFingerprint: child, expectedGitSnapshot: dirty, gitSnapshot: dirty, dirtyApprovalPath: approvalPath, dependencies: deps,
    });
    assert.equal(registered.status, "registered");
    if (registered.status !== "registered") return;
    assert.equal(existsSync(approvalPath), false);
    assert.deepEqual(registered.borrower.approvedMutationPaths, ["new-approved.ts", "ticket-work.ts"]);
    assert.doesNotMatch(registered.diagnostic, /private-receipt-id|private-tool-call-reference|dirty-parent-capability|[0-9a-f]{64}/);
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), leaseBytes);

    const escaped = captureRepositoryGitSnapshot(root, (args) => {
      if (args[0] === "symbolic-ref") return `${dirty.branch}\n`;
      if (args[0] === "rev-parse") return `${dirty.head}\n`;
      if (args[0] === "status") return `${Buffer.from(dirty.statusPorcelainV2Base64!, "base64").toString("utf8")}? outside.ts\0`;
      throw new Error("unexpected command");
    });
    const finalization = finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: registered.borrower.borrowerToken, deploymentId: "d-child",
      finalGitSnapshot: escaped, dependencies: { ...deps, getCurrentProcessFingerprint: () => child },
    });
    assert.equal(finalization.status, "scope-noncompliant");
    if (finalization.status === "scope-noncompliant") {
      assert.equal(finalization.parentLease, "retained");
      assert.equal(finalization.finalGitSnapshot.statusEntries?.at(-1)?.path, "outside.ts");
    }
    const replay = registerRepositoryMutationBorrower({
      capability: "dirty-parent-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-replay", deploymentDirectory: join(root, "replay"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: dirty.branch, timeoutSeconds: 60,
      pid: child.pid, processFingerprint: child, expectedGitSnapshot: dirty, gitSnapshot: dirty, dirtyApprovalPath: approvalPath, dependencies: deps,
    });
    assert.equal(replay.status, "rejected");
    if (replay.status === "rejected") assert.equal(replay.category, "dirty-approval");

    const external = join(root, "external-receipt-target");
    writeFileSync(external, "protected target\n", { mode: 0o600 });
    for (const attack of ["symlink", "hardlink", "oversized"] as const) {
      if (attack === "symlink") symlinkSync(external, approvalPath);
      else if (attack === "hardlink") linkSync(external, approvalPath);
      else writeFileSync(approvalPath, "x".repeat(MAX_REPOSITORY_DIRTY_APPROVAL_BYTES + 1), { mode: 0o600 });
      const rejected = registerRepositoryMutationBorrower({
        capability: "dirty-parent-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
        deploymentId: `d-${attack}`, deploymentDirectory: join(root, attack), runtime: "pi", team: "builder", mode: "implement",
        launchMode: "background", ticket: "PAP-191", branch: dirty.branch, timeoutSeconds: 60,
        pid: child.pid, processFingerprint: child, expectedGitSnapshot: dirty, gitSnapshot: dirty, dirtyApprovalPath: approvalPath, dependencies: deps,
      });
      assert.equal(rejected.status, "rejected");
      if (rejected.status === "rejected") assert.equal(rejected.category, "dirty-approval");
      assert.equal(readFileSync(external, "utf8"), "protected target\n");
      assert.equal(existsSync(approvalPath), false);
    }
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), leaseBytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dirty receipt drift in path, XY, full HEAD, or branch consumes authority and admits no borrower", () => {
  const cases = [
    { name: "path", candidate: (root: string) => completeSnapshot(root, "other.ts") },
    { name: "xy", candidate: (root: string) => completeSnapshot(root, "ticket-work.ts", "M.") },
    { name: "head", candidate: (root: string) => completeSnapshot(root, "ticket-work.ts", ".M", "f".repeat(40)) },
    { name: "branch", candidate: (root: string) => completeSnapshot(root, "ticket-work.ts", ".M", "d".repeat(40), "feature/PAP-191-drifted") },
  ];
  for (const item of cases) {
    const root = fixture(`dirty-drift-${item.name}`);
    const parent = fingerprint(45601);
    const child = fingerprint(45602);
    const deps = familyDependencies([parent, child]);
    const approvedSnapshot = completeSnapshot(root);
    const parentDirectory = join(root, "parent");
    try {
      const acquired = acquireRepositoryMutationLease({
        canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-parent", deploymentDirectory: parentDirectory,
        runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", pid: parent.pid,
        processFingerprint: parent, ownershipToken: "drift-capability", gitSnapshot: approvedSnapshot, dependencies: deps,
      });
      assert.equal(acquired.status, "acquired");
      if (acquired.status !== "acquired") continue;
      const inspection = inspectRepositoryMutationLease(root, deps);
      const approval: RepositoryDirtyBorrowApproval = {
        schemaVersion: 1, receiptId: `receipt-${item.name}`, approvalReference: `call-${item.name}`,
        approvedAt: "2026-09-11T13:00:00.000Z", action: "preserve-and-continue", parentDeploymentId: "d-parent",
        parentDeploymentDirectory: parentDirectory, parentProcessFingerprint: parent, parentLeaseEvidenceIdentity: inspection.evidenceIdentity!,
        canonicalRepoKey: "fixture", canonicalRepoRoot: root, ticket: "PAP-191", branch: approvedSnapshot.branch,
        snapshot: approvedSnapshot, classifications: [{ path: "ticket-work.ts", classification: "active-ticket-produced" }], plannedNewPaths: [],
      };
      const approvalPath = publishRepositoryDirtyBorrowApproval(approval, deps);
      const parentBytes = readFileSync(repositoryMutationLeasePath(root));
      const candidate = item.candidate(root);
      const result = registerRepositoryMutationBorrower({
        capability: "drift-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
        deploymentId: "d-child", deploymentDirectory: join(root, "child"), runtime: "pi", team: "builder", mode: "implement",
        launchMode: "background", ticket: "PAP-191", branch: approvedSnapshot.branch, timeoutSeconds: 60,
        pid: child.pid, processFingerprint: child, expectedGitSnapshot: candidate, gitSnapshot: candidate,
        dirtyApprovalPath: approvalPath, dependencies: deps,
      });
      assert.equal(result.status, "rejected", item.name);
      assert.equal(existsSync(approvalPath), false, `${item.name}: matching attempt must consume the receipt`);
      assert.equal(existsSync(repositoryMutationBorrowerPath(root)), false);
      assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), parentBytes);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("borrow rejection matrix fails closed with bounded redacted diagnostics and no parent mutation", () => {
  const cases = [
    { name: "capability", patch: { capability: "wrong-secret" } },
    { name: "parent", patch: { parentDeploymentId: "d-unrelated" } },
    { name: "repository", patch: { canonicalRepoKey: "unrelated" } },
    { name: "child", patch: { deploymentId: "d-parent" } },
    { name: "runtime", patch: { runtime: "opencode" as const } },
    { name: "team", patch: { team: "requirements" } },
    { name: "mode", patch: { mode: "orchestrator" } },
    { name: "launch", patch: { launchMode: "foreground" as const } },
    { name: "ticket", patch: { ticket: "PAP-192" } },
    { name: "branch", patch: { branch: "feature/PAP-191-other" } },
    { name: "snapshot", patch: { expectedGitSnapshot: { ...snapshot, head: "f".repeat(40) } } },
    { name: "timeout", patch: { timeoutSeconds: 59 } },
  ] as const;
  for (const rejection of cases) {
    const root = fixture(`borrow-reject-${rejection.name}`);
    const parent = fingerprint(45600 + rejection.name.length);
    const child = fingerprint(45700 + rejection.name.length);
    const deps = familyDependencies([parent, child]);
    try {
      assert.equal(acquireRepositoryMutationLease({
        canonicalRepoKey: "fixture",
        canonicalRepoRoot: root,
        deploymentId: "d-parent",
        deploymentDirectory: join(root, "parent"),
        runtime: "pi",
        mode: "orchestrator",
        pid: parent.pid,
        processFingerprint: parent,
        ownershipToken: "matrix-private-capability",
        gitSnapshot: snapshot,
        dependencies: deps,
      }).status, "acquired");
      const exactLease = readFileSync(repositoryMutationLeasePath(root));
      const result = registerRepositoryMutationBorrower({
        capability: "matrix-private-capability",
        canonicalRepoKey: "fixture",
        canonicalRepoRoot: root,
        parentDeploymentId: "d-parent",
        deploymentId: "d-child",
        deploymentDirectory: join(root, "child"),
        runtime: "pi",
        team: "builder",
        mode: "implement",
        launchMode: "background",
        ticket: "PAP-191",
        branch: snapshot.branch,
        timeoutSeconds: 60,
        pid: child.pid,
        processFingerprint: child,
        gitSnapshot: snapshot,
        dependencies: deps,
        ...rejection.patch,
      });
      assert.equal(result.status, "rejected", rejection.name);
      if (result.status === "rejected") {
        assert.ok(result.diagnostic.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS);
        assert.match(result.diagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
        assert.doesNotMatch(result.diagnostic, /matrix-private-capability|wrong-secret/);
      }
      assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), exactLease);
      assert.equal(existsSync(repositoryMutationBorrowerPath(root)), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("forbidden parent runtime/mode and stale parent fingerprints reject before borrower publication", () => {
  for (const parentCase of [
    { name: "runtime", runtime: "opencode" as const, mode: "orchestrator", parentLive: true },
    { name: "mode", runtime: "pi" as const, mode: "implement", parentLive: true },
    { name: "stale", runtime: "pi" as const, mode: "orchestrator", parentLive: false },
  ]) {
    const root = fixture(`borrow-parent-${parentCase.name}`);
    const parent = fingerprint(45750 + parentCase.name.length);
    const child = fingerprint(45780 + parentCase.name.length);
    const acquireDeps = familyDependencies([parent, child]);
    try {
      const acquired = acquireRepositoryMutationLease({
        canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-parent", deploymentDirectory: join(root, "parent"),
        runtime: parentCase.runtime, mode: parentCase.mode, pid: parent.pid, processFingerprint: parent,
        ownershipToken: "parent-matrix-capability", gitSnapshot: snapshot, dependencies: acquireDeps,
      });
      assert.equal(acquired.status, "acquired");
      const parentBytes = readFileSync(repositoryMutationLeasePath(root));
      const admissionDeps = familyDependencies(parentCase.parentLive ? [parent, child] : [child]);
      const result = registerRepositoryMutationBorrower({
        capability: "parent-matrix-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
        deploymentId: "d-child", deploymentDirectory: join(root, "child"), runtime: "pi", team: "builder", mode: "implement",
        launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60,
        pid: child.pid, processFingerprint: child, gitSnapshot: snapshot, dependencies: admissionDeps,
      });
      assert.equal(result.status, "rejected", parentCase.name);
      if (result.status === "rejected") {
        assert.equal(result.category, parentCase.name === "stale" ? "parent-state" : "parent-identity");
        assert.match(result.diagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      }
      assert.equal(existsSync(repositoryMutationBorrowerPath(root)), false);
      assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), parentBytes);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("every dirty Git category rejects borrowing with and without force before evidence publication", () => {
  for (const dirtyField of ["stagedCount", "unstagedCount", "untrackedCount"] as const) {
    for (const force of [false, true]) {
      const root = fixture(`borrow-dirty-${dirtyField}-${force}`);
      const parent = fingerprint(45801);
      const child = fingerprint(45802);
      const deps = familyDependencies([parent, child]);
      try {
        assert.equal(acquireRepositoryMutationLease({
          canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-parent", deploymentDirectory: join(root, "parent"),
          runtime: "pi", mode: "orchestrator", pid: parent.pid, processFingerprint: parent, ownershipToken: "dirty-capability", gitSnapshot: snapshot, dependencies: deps,
        }).status, "acquired");
        const leaseBytes = readFileSync(repositoryMutationLeasePath(root));
        const dirty = Object.freeze({ ...snapshot, [dirtyField]: 1, dirty: true, statusSummary: `${dirtyField}=1` });
        const result = registerRepositoryMutationBorrower({
          capability: "dirty-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
          deploymentId: "d-child", deploymentDirectory: join(root, "child"), runtime: "pi", team: "builder", mode: "implement",
          launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60, pid: child.pid, processFingerprint: child,
          gitSnapshot: dirty, force, dependencies: deps,
        });
        assert.equal(result.status, "rejected");
        if (result.status === "rejected") assert.equal(result.category, "dirty-approval");
        assert.equal(existsSync(repositoryMutationBorrowerPath(root)), false);
        assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), leaseBytes);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test("live siblings and abnormal-parent borrowers gate release and force even after PID death", () => {
  const root = fixture("borrow-lifecycle");
  const parent = fingerprint(45901);
  const launcher = fingerprint(45902);
  const child = fingerprint(45903);
  const liveFamily = familyDependencies([parent, launcher, child]);
  try {
    assert.equal(acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-parent", deploymentDirectory: join(root, "parent"),
      runtime: "pi", mode: "orchestrator", pid: parent.pid, processFingerprint: parent, ownershipToken: "family-capability", gitSnapshot: snapshot, dependencies: liveFamily,
    }).status, "acquired");
    const parentBytes = readFileSync(repositoryMutationLeasePath(root));
    const first = registerRepositoryMutationBorrower({
      capability: "family-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-first", deploymentDirectory: join(root, "first"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60, pid: launcher.pid, processFingerprint: launcher,
      gitSnapshot: snapshot, dependencies: liveFamily,
    });
    assert.equal(first.status, "registered");
    if (first.status !== "registered") return;
    const second = registerRepositoryMutationBorrower({
      capability: "family-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-second", deploymentDirectory: join(root, "second"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60, pid: child.pid, processFingerprint: child,
      gitSnapshot: snapshot, force: true, dependencies: liveFamily,
    });
    assert.equal(second.status, "rejected");
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: root, ownershipToken: "family-capability", dependencies: liveFamily }).status, "borrower-live");
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), parentBytes);

    assert.equal(transferRepositoryMutationBorrower({ canonicalRepoRoot: root, borrowerToken: first.borrower.borrowerToken, nextProcessFingerprint: child, dependencies: liveFamily }).status, "transferred");
    const childOnly = familyDependencies([child]);
    assert.equal(inspectRepositoryMutationLease(root, childOnly).state, "stale");
    assert.equal(inspectRepositoryMutationBorrower(root, childOnly).state, "live");
    const blocked = acquire(root, fingerprint(45904), { force: true, deps: familyDependencies([child, fingerprint(45904)]) });
    assert.equal(blocked.status, "rejected");
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), parentBytes);

    const replacement = fingerprint(45905);
    const borrowerBytes = readFileSync(repositoryMutationBorrowerPath(root));
    const recovered = acquire(root, replacement, { force: true, deps: familyDependencies([replacement]) });
    assert.equal(recovered.status, "rejected");
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: root, ownershipToken: "family-capability", dependencies: familyDependencies([replacement]) }).status, "borrower-invalid");
    assert.deepEqual(readFileSync(repositoryMutationBorrowerPath(root)), borrowerBytes);
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), parentBytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("matching borrower finalization advances live parent authority and admits the next clean child", () => {
  const root = fixture("borrow-finalization");
  const snapshot = completeCleanSnapshot(root, "a".repeat(40));
  const parent = fingerprint(45911);
  const firstProcess = fingerprint(45912);
  const secondProcess = fingerprint(45913);
  const liveFamily = familyDependencies([parent, firstProcess, secondProcess]);
  const finalSnapshot = completeCleanSnapshot(root, "b".repeat(40));
  try {
    const acquired = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-parent", deploymentDirectory: join(root, "parent"),
      runtime: "pi", mode: "orchestrator", pid: parent.pid, processFingerprint: parent, ownershipToken: "finalize-capability",
      gitSnapshot: snapshot, dependencies: liveFamily,
    });
    assert.equal(acquired.status, "acquired");
    const parentBytes = readFileSync(repositoryMutationLeasePath(root));
    const first = registerRepositoryMutationBorrower({
      capability: "finalize-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-first", deploymentDirectory: join(root, "first"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60,
      pid: firstProcess.pid, processFingerprint: firstProcess, gitSnapshot: snapshot, dependencies: liveFamily,
    });
    assert.equal(first.status, "registered");
    if (first.status !== "registered") return;
    const failedPublication = finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: first.borrower.borrowerToken, deploymentId: "d-first",
      finalGitSnapshot: finalSnapshot,
      dependencies: { ...liveFamily, getCurrentProcessFingerprint: () => firstProcess, publishParentAuthoritySnapshot: () => { throw new Error("registry mismatch"); } },
    });
    assert.deepEqual(failedPublication, { status: "invalid-evidence" });
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(root)), parentBytes, "failed publication rolls back the parent authority snapshot");
    assert.notEqual(inspectRepositoryMutationBorrower(root, liveFamily).state, "absent", "failed publication retains the blocking borrower");

    const finalized = finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: first.borrower.borrowerToken, deploymentId: "d-first",
      finalGitSnapshot: finalSnapshot, dependencies: { ...liveFamily, getCurrentProcessFingerprint: () => firstProcess },
    });
    assert.deepEqual(finalized, { status: "finalized", parentLease: "retained", finalGitSnapshot: finalSnapshot });
    assert.deepEqual(finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: first.borrower.borrowerToken, deploymentId: "d-first",
      finalGitSnapshot: finalSnapshot, dependencies: { ...liveFamily, getCurrentProcessFingerprint: () => firstProcess },
    }), { status: "absent" });
    assert.notDeepEqual(readFileSync(repositoryMutationLeasePath(root)), parentBytes);
    assert.equal(inspectRepositoryMutationLease(root, liveFamily).lease?.preLaunchGitSnapshot.head, snapshot.head);
    assert.equal(inspectRepositoryMutationLease(root, liveFamily).lease?.authorityGitSnapshot?.head, finalSnapshot.head);
    assert.equal(inspectRepositoryMutationBorrower(root, liveFamily).state, "absent");

    const stale = registerRepositoryMutationBorrower({
      capability: "finalize-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-stale", deploymentDirectory: join(root, "stale"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60,
      pid: secondProcess.pid, processFingerprint: secondProcess, gitSnapshot: snapshot, dependencies: liveFamily,
    });
    assert.equal(stale.status, "rejected");
    if (stale.status === "rejected") assert.equal(stale.category, "parent-authority-snapshot");

    const second = registerRepositoryMutationBorrower({
      capability: "finalize-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-second", deploymentDirectory: join(root, "second"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60,
      pid: secondProcess.pid, processFingerprint: secondProcess, gitSnapshot: finalSnapshot, dependencies: liveFamily,
    });
    assert.equal(second.status, "registered");
    if (second.status !== "registered") return;
    const terminalParent = familyDependencies([secondProcess]);
    const terminal = finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: second.borrower.borrowerToken, deploymentId: "d-second",
      finalGitSnapshot: finalSnapshot, dependencies: { ...terminalParent, getCurrentProcessFingerprint: () => secondProcess },
    });
    assert.equal(terminal.status, "finalized");
    if (terminal.status === "finalized") assert.equal(terminal.parentLease, "released");
    assert.equal(inspectRepositoryMutationLease(root, terminalParent).state, "absent");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("borrower finalization handles token mismatch, uncertainty, death without proof, and matching terminal execution", () => {
  const root = fixture("borrow-finalization-statuses");
  const snapshot = completeCleanSnapshot(root, "a".repeat(40));
  const parent = fingerprint(45915);
  const runner = fingerprint(45916);
  const contender = fingerprint(45917);
  const liveFamily = familyDependencies([parent, runner, contender]);
  try {
    assert.equal(acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-parent", deploymentDirectory: join(root, "parent"),
      runtime: "pi", mode: "orchestrator", pid: parent.pid, processFingerprint: parent, ownershipToken: "status-capability",
      gitSnapshot: snapshot, dependencies: liveFamily,
    }).status, "acquired");
    const registration = registerRepositoryMutationBorrower({
      canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent", deploymentId: "d-runner",
      deploymentDirectory: join(root, "runner"), runtime: "pi", team: "builder", mode: "implement", launchMode: "background",
      ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60, pid: runner.pid, processFingerprint: runner,
      gitSnapshot: snapshot, dependencies: { ...liveFamily, isProcessInLineage: () => true },
    });
    assert.equal(registration.status, "registered");
    if (registration.status !== "registered") return;
    assert.deepEqual(finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: "wrong", deploymentId: "d-runner", finalGitSnapshot: snapshot, dependencies: liveFamily,
    }), { status: "token-mismatch" });

    const uncertain = finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: registration.borrower.borrowerToken, deploymentId: "d-runner", finalGitSnapshot: snapshot,
      dependencies: {
        ...liveFamily,
        getProcessFingerprint: (pid) => pid === parent.pid ? parent : undefined,
        isProcessAlive: (pid) => pid === runner.pid,
      },
    });
    assert.equal(uncertain.status, "uncertain-live");
    assert.equal(inspectRepositoryMutationBorrower(root, liveFamily).state, "live");
    assert.equal((JSON.parse(readFileSync(repositoryMutationBorrowerPath(root), "utf8")) as Record<string, unknown>)["finalizationState"], "finalizing");

    const sibling = registerRepositoryMutationBorrower({
      capability: "status-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-sibling", deploymentDirectory: join(root, "sibling"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60,
      pid: contender.pid, processFingerprint: contender, gitSnapshot: snapshot, force: true, dependencies: liveFamily,
    });
    assert.equal(sibling.status, "rejected");
    if (sibling.status === "rejected") assert.equal(sibling.category, "borrower-state");

    const afterDeath = finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: registration.borrower.borrowerToken, deploymentId: "d-runner", finalGitSnapshot: snapshot,
      dependencies: { ...liveFamily, getProcessFingerprint: (pid) => pid === parent.pid ? parent : undefined, isProcessAlive: () => false },
    });
    assert.equal(afterDeath.status, "invalid-evidence");
    assert.notEqual(inspectRepositoryMutationBorrower(root).state, "absent");
    const terminal = finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: registration.borrower.borrowerToken, deploymentId: "d-runner", finalGitSnapshot: snapshot,
      dependencies: { ...liveFamily, getCurrentProcessFingerprint: () => runner },
    });
    assert.equal(terminal.status, "finalized");
    assert.equal(inspectRepositoryMutationBorrower(root).state, "absent");

    const malformed = registerRepositoryMutationBorrower({
      capability: "status-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-malformed", deploymentDirectory: join(root, "malformed"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60,
      pid: contender.pid, processFingerprint: contender, gitSnapshot: snapshot, dependencies: liveFamily,
    });
    assert.equal(malformed.status, "registered");
    writeFileSync(repositoryMutationBorrowerPath(root), "{ malformed\n", { mode: 0o600 });
    assert.deepEqual(finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: root, borrowerToken: "unpublished", deploymentId: "d-malformed", finalGitSnapshot: snapshot, dependencies: liveFamily,
    }), { status: "invalid-evidence" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parent finalization waits until borrower mismatch and stops at timeout plus 5000ms without releasing live family authority", async () => {
  const setup = (name: string) => {
    const root = fixture(name);
    const parent = fingerprint(name === "borrow-wait-release" ? 45921 : 45931);
    const child = fingerprint(name === "borrow-wait-release" ? 45922 : 45932);
    const deps = familyDependencies([parent, child]);
    assert.equal(acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: root, deploymentId: "d-parent", deploymentDirectory: join(root, "parent"),
      runtime: "pi", mode: "orchestrator", pid: parent.pid, processFingerprint: parent, ownershipToken: "wait-capability",
      gitSnapshot: snapshot, dependencies: deps,
    }).status, "acquired");
    const registration = registerRepositoryMutationBorrower({
      capability: "wait-capability", canonicalRepoKey: "fixture", canonicalRepoRoot: root, parentDeploymentId: "d-parent",
      deploymentId: "d-child", deploymentDirectory: join(root, "child"), runtime: "pi", team: "builder", mode: "implement",
      launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60,
      pid: child.pid, processFingerprint: child, gitSnapshot: snapshot, dependencies: deps,
    });
    assert.equal(registration.status, "registered");
    return { root, parent, child, registeredAt: Date.parse("2026-09-11T13:00:00.000Z") };
  };

  const released = setup("borrow-wait-release");
  let releaseClock = released.registeredAt;
  let childLive = true;
  try {
    const result = await finalizeRepositoryMutationLease({
      canonicalRepoRoot: released.root,
      ownershipToken: "wait-capability",
      dependencies: {
        now: () => releaseClock,
        sleep: async (milliseconds) => { releaseClock += milliseconds; childLive = false; },
        getProcessFingerprint: (pid) => pid === released.parent.pid ? released.parent : childLive && pid === released.child.pid ? released.child : undefined,
      },
    });
    assert.equal(result.status, "borrower-invalid");
    assert.equal(result.waitedMs, 100);
    assert.notEqual(inspectRepositoryMutationLease(released.root).state, "absent");
  } finally {
    rmSync(released.root, { recursive: true, force: true });
  }

  const retained = setup("borrow-wait-retain");
  let retainedClock = retained.registeredAt;
  try {
    const parentBytes = readFileSync(repositoryMutationLeasePath(retained.root));
    const result = await finalizeRepositoryMutationLease({
      canonicalRepoRoot: retained.root,
      ownershipToken: "wait-capability",
      dependencies: {
        now: () => retainedClock,
        sleep: async () => { retainedClock += 65_000; },
        getProcessFingerprint: (pid) => pid === retained.parent.pid ? retained.parent : pid === retained.child.pid ? retained.child : undefined,
      },
    });
    assert.equal(result.status, "borrower-live");
    assert.equal(result.waitedMs, 65_000);
    assert.match(result.diagnostic ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
    assert.ok((result.diagnostic ?? "").length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS);
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(retained.root)), parentBytes);
    assert.equal(inspectRepositoryMutationBorrower(retained.root, familyDependencies([retained.child])).state, "live");
  } finally {
    rmSync(retained.root, { recursive: true, force: true });
  }
});

test("borrower diagnostics distinguish dirty approval, sibling/finalizing, context, and clean recovery", () => {
  const root = fixture("borrow-diagnostics");
  try {
    const render = (category: string) => formatRepositoryBorrowerDiagnostic({ category, reason: "fixture", canonicalRepoKey: "fixture", canonicalRepoRoot: root });
    const diagnostics: string[] = [];
    for (const category of ["dirty-approval", "child-context"]) {
      const diagnostic = render(category);
      diagnostics.push(diagnostic);
      assert.match(diagnostic, /fresh complete NUL-safe Git snapshot.*one classification/s);
      assert.match(diagnostic, /fresh one-use Sinh approval.*unchanged immediate and mutex-held rereads/s);
    }
    for (const category of ["borrower-state", "sibling-finalizing", "parent-finalization", "uncertain-live", "owner-finalization-borrower-live"]) {
      const diagnostic = render(category);
      diagnostics.push(diagnostic);
      assert.match(diagnostic, /preserve the blocking borrower\/finalizing evidence/);
      assert.match(diagnostic, /verify the recorded sibling runner has terminated/);
      assert.match(diagnostic, /finalize the matching borrower only after verified death/);
      assert.match(diagnostic, /do not dispatch a sibling or unrelated builder while liveness is uncertain/);
      assert.doesNotMatch(diagnostic, /zero-entry Git snapshot|for clean borrowing|ordinary clean retry/i);
    }
    const clean = render("clean-recovery");
    diagnostics.push(clean);
    assert.match(clean, /for clean borrowing.*zero-entry Git snapshot/);
    for (const diagnostic of diagnostics) {
      assert.match(diagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.ok(diagnostic.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("all evidence diagnostics are bounded and expose only applicable recovery commands", () => {
  const root = fixture("diagnostics");
  try {
    for (const state of ["absent", "live", "stale", "malformed", "oversized", "root-conflicting"] as const) {
      const diagnostic = formatRepositoryAdmissionDiagnostic({
        canonicalRepoKey: `repo-${"k".repeat(1_000)}`,
        canonicalRepoRoot: root,
        inspection: {
          state,
          reason: "r".repeat(3_000),
          leasePath: repositoryMutationLeasePath(root),
          ...(!["live", "absent"].includes(state) ? { evidenceIdentity: `v1-${"a".repeat(64)}` } : {}),
          ...(state === "live" ? { observedOwner: { deploymentId: "d-live", runtime: "pi", mode: "implement", processFingerprint: fingerprint(46001) } } : {}),
        },
      });
      assert.ok(diagnostic.length <= MAX_REPOSITORY_DIAGNOSTIC_CHARS, `${state}: ${diagnostic.length}`);
      assert.match(diagnostic, new RegExp(`state=${state}`));
      if (state === "live") assert.doesNotMatch(diagnostic, /--force|manual quarantine|\bmv\b/i);
      if (!["live", "absent"].includes(state)) {
        assert.match(diagnostic, /--force.*Safe manual quarantine/s);
        assert.match(diagnostic, /ppa.*repository.*quarantine.*--expected-evidence/s);
        assert.doesNotMatch(diagnostic, /\bmv\b/);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Git-state recorder covers every NFR-7 mutation category and preserves allowed reads", () => {
  const root = mkdtempSync(join(tmpdir(), "git-state-recorder-self-"));
  try {
    mkdirSync(join(root, "repo"));
    execFileSync("git", ["init", "-q"], { cwd: join(root, "repo") });
    const recorder = installGitStateRecorder(root);
    const env = { ...process.env, PATH: `${recorder.binDir}:${process.env["PATH"] ?? ""}` };
    const commands = [
      ["stash", "list"],
      ["commit", "--dry-run"],
      ["reset", "--", "missing"],
      ["clean", "-n"],
      ["restore", "--", "missing"],
      ["checkout", "--", "missing"],
      ["branch", "-D", "missing"],
      ["worktree", "list"],
      ["symbolic-ref", "--quiet", "HEAD"],
      ["rev-parse", "--git-dir"],
      ["status", "--porcelain=v1"],
    ];
    for (const args of commands) {
      try { execFileSync("git", args, { cwd: join(root, "repo"), env, stdio: "ignore" }); } catch { /* failing mutations are still observed before Git executes */ }
    }
    assert.deepEqual(recorder.readOperations().map((args) => args[0]), ["stash", "commit", "reset", "clean", "restore", "checkout", "branch", "worktree"]);
    assert.deepEqual(recorder.readCommands().slice(-3).map((args) => args[0]), ["symbolic-ref", "rev-parse", "status"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("linked worktrees admit only one source/check owner and preserve uncertain legacy implement evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-repository-linked-slots-"));
  const primary = join(root, "primary");
  const worktreeA = join(root, "worktree-a");
  const worktreeB = join(root, "worktree-b");
  mkdirSync(primary);
  git(["init", "-b", "develop"], primary);
  git(["config", "user.email", "test@example.com"], primary);
  git(["config", "user.name", "Test"], primary);
  writeFileSync(join(primary, "README.md"), "# slots\n");
  git(["add", "README.md"], primary);
  git(["commit", "-m", "initial"], primary);
  git(["worktree", "add", "-b", "feature/PAP-195-a", worktreeA], primary);
  git(["worktree", "add", "-b", "feature/PAP-195-b", worktreeB], primary);

  const owners = [fingerprint(50101), fingerprint(50102), fingerprint(50103), fingerprint(50104), fingerprint(50105), fingerprint(50106)];
  const deps = familyDependencies(owners);
  const acquireSlot = (worktreeRoot: string, mode: string, owner: ProcessFingerprint) => acquireRepositoryMutationLease({
    canonicalRepoKey: "fixture",
    canonicalRepoRoot: primary,
    worktreeRoot,
    deploymentId: `d-${owner.pid}`,
    deploymentDirectory: join(root, `d-${owner.pid}`),
    runtime: "pi",
    team: "builder",
    mode,
    launchMode: "foreground",
    pid: owner.pid,
    processFingerprint: owner,
    gitSnapshot: snapshot,
    dependencies: deps,
  });
  try {
    const orchestratorA = acquireSlot(worktreeA, "orchestrator", owners[0]!);
    const implementA = acquireSlot(worktreeA, "implement", owners[1]!);
    const duplicateOrchestratorA = acquireSlot(worktreeA, "orchestrator", owners[2]!);
    const duplicateImplementA = acquireSlot(worktreeA, "review-fix", owners[3]!);
    const orchestratorB = acquireSlot(worktreeB, "orchestrator", owners[4]!);
    const implementB = acquireSlot(worktreeB, "implement", owners[5]!);

    assert.equal(orchestratorA.status, "acquired");
    assert.equal(implementA.status, "rejected");
    assert.equal(duplicateOrchestratorA.status, "rejected");
    assert.equal(duplicateImplementA.status, "rejected");
    assert.equal(orchestratorB.status, "acquired");
    assert.equal(implementB.status, "rejected");
    if (orchestratorA.status !== "acquired" || orchestratorB.status !== "acquired") assert.fail("expected independent worktrees to acquire");

    const gitDirA = git(["rev-parse", "--path-format=absolute", "--git-dir"], worktreeA);
    const gitDirB = git(["rev-parse", "--path-format=absolute", "--git-dir"], worktreeB);
    assert.equal(orchestratorA.leasePath, join(gitDirA, "pa-repository-mutation.lease.json"));
    assert.equal(implementA.leasePath, join(gitDirA, "pa-repository-mutation.implement.lease.json"));
    assert.equal(orchestratorB.leasePath, join(gitDirB, "pa-repository-mutation.lease.json"));
    assert.equal(implementB.leasePath, join(gitDirB, "pa-repository-mutation.implement.lease.json"));
    assert.equal(statSync(orchestratorA.leasePath).mode & 0o777, 0o600);
    assert.equal(existsSync(implementA.leasePath), false);

    assert.equal(existsSync(orchestratorA.leasePath), true, "implement release must preserve orchestrator evidence");
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: primary, worktreeRoot: worktreeA, slot: "orchestrator", ownershipToken: orchestratorA.lease.ownershipToken, dependencies: deps }).status, "released");

    const staleOwner = fingerprint(50107);
    const replacementOwner = fingerprint(50108);
    const stale = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: primary, worktreeRoot: worktreeA,
      deploymentId: "d-stale", deploymentDirectory: join(root, "d-stale"), runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground",
      pid: staleOwner.pid, processFingerprint: staleOwner, gitSnapshot: snapshot, dependencies: familyDependencies([staleOwner]),
    });
    assert.equal(stale.status, "acquired");
    if (stale.status !== "acquired") assert.fail("stale fixture did not acquire");
    const recovered = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: primary, worktreeRoot: worktreeA,
      deploymentId: "d-replacement", deploymentDirectory: join(root, "d-replacement"), runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", force: true,
      pid: replacementOwner.pid, processFingerprint: replacementOwner, gitSnapshot: snapshot, dependencies: familyDependencies([replacementOwner]),
    });
    assert.equal(recovered.status, "rejected");
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: primary, worktreeRoot: worktreeA, slot: "orchestrator", ownershipToken: stale.lease.ownershipToken, dependencies: familyDependencies([replacementOwner]) }).status, "released");

    // Each historical implement shape excludes a fresh direct owner, including
    // stale, opaque retired-runtime, malformed and live-but-invalid evidence.
    const implementPath = repositoryMutationLeasePath(worktreeA, "implement");
    for (const bytes of ["{ legacy-private-sentinel", JSON.stringify({ ...stale.lease, runtime: "opaque-retired-runtime", slot: "implement" }), JSON.stringify({ processFingerprint: owners[1] })]) {
      writeFileSync(implementPath, bytes, { mode: 0o600 });
      const before = readFileSync(implementPath);
      assert.equal(acquireSlot(worktreeA, "orchestrator", replacementOwner).status, "rejected");
      assert.deepEqual(readFileSync(implementPath), before);
      assert.equal(existsSync(stale.leasePath), false);
    }

    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: primary, worktreeRoot: worktreeB, slot: "orchestrator", ownershipToken: orchestratorB.lease.ownershipToken, dependencies: deps }).status, "released");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("linked-worktree inherited borrower occupies only that worktree's implement slot", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-repository-linked-borrower-"));
  const primary = join(root, "primary");
  const worktreeA = join(root, "worktree-a");
  const worktreeB = join(root, "worktree-b");
  mkdirSync(primary);
  git(["init", "-b", "develop"], primary);
  git(["config", "user.email", "test@example.com"], primary);
  git(["config", "user.name", "Test"], primary);
  writeFileSync(join(primary, "README.md"), "# borrower\n");
  git(["add", "README.md"], primary);
  git(["commit", "-m", "initial"], primary);
  git(["worktree", "add", "-b", snapshot.branch, worktreeA], primary);
  git(["worktree", "add", "-b", "feature/PAP-191-sibling", worktreeB], primary);
  const parent = fingerprint(50201);
  const child = fingerprint(50202);
  const contender = fingerprint(50203);
  const sibling = fingerprint(50204);
  const deps = familyDependencies([parent, child, contender, sibling]);
  try {
    const parentLease = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: primary, worktreeRoot: worktreeA,
      deploymentId: "d-parent", deploymentDirectory: join(root, "d-parent"), runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground",
      pid: parent.pid, processFingerprint: parent, gitSnapshot: snapshot, dependencies: deps,
    });
    assert.equal(parentLease.status, "acquired");
    if (parentLease.status !== "acquired") assert.fail("parent did not acquire");
    const borrower = registerRepositoryMutationBorrower({
      capability: parentLease.lease.ownershipToken,
      canonicalRepoKey: "fixture", canonicalRepoRoot: primary, worktreeRoot: worktreeA,
      parentDeploymentId: "d-parent", deploymentId: "d-child", deploymentDirectory: join(root, "d-child"),
      runtime: "pi", team: "builder", mode: "implement", launchMode: "background", ticket: "PAP-191", branch: snapshot.branch, timeoutSeconds: 60,
      pid: child.pid, processFingerprint: child, expectedGitSnapshot: snapshot, gitSnapshot: snapshot, dependencies: deps,
    });
    assert.equal(borrower.status, "registered");
    if (borrower.status !== "registered") assert.fail("borrower did not register");

    const parentBytes = readFileSync(repositoryMutationLeasePath(worktreeA));
    const borrowerBytes = readFileSync(repositoryMutationBorrowerPath(worktreeA));
    const blocked = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: primary, worktreeRoot: worktreeA,
      deploymentId: "d-contender", deploymentDirectory: join(root, "d-contender"), runtime: "pi", team: "builder", mode: "implement", launchMode: "foreground",
      pid: contender.pid, processFingerprint: contender, gitSnapshot: snapshot, dependencies: deps,
    });
    const admittedSibling = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: primary, worktreeRoot: worktreeB,
      deploymentId: "d-sibling", deploymentDirectory: join(root, "d-sibling"), runtime: "pi", team: "builder", mode: "implement", launchMode: "foreground",
      pid: sibling.pid, processFingerprint: sibling, gitSnapshot: snapshot, dependencies: deps,
    });
    assert.equal(blocked.status, "rejected");
    if (blocked.status === "rejected") {
      assert.match(blocked.diagnostic, /retained legacy owner evidence blocks a second source\/check holder/);
      assert.match(blocked.diagnostic, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.ok(blocked.diagnostic.length <= 2000);
      assert.equal(blocked.diagnostic.includes(primary), false);
      assert.equal(blocked.diagnostic.includes(worktreeA), false);
      assert.doesNotMatch(blocked.diagnostic, /ownershipToken|borrowerToken|startTimeTicks|bootId/);
    }

    const staleBlocked = acquireRepositoryMutationLease({
      canonicalRepoKey: "fixture", canonicalRepoRoot: primary, worktreeRoot: worktreeA,
      deploymentId: "d-stale-contender", deploymentDirectory: join(root, "d-stale-contender"), runtime: "pi", team: "builder", mode: "implement", launchMode: "foreground",
      pid: contender.pid, processFingerprint: contender, gitSnapshot: snapshot, dependencies: familyDependencies([parent, contender, sibling]),
    });
    assert.equal(staleBlocked.status, "rejected");
    if (staleBlocked.status === "rejected") {
      assert.equal(staleBlocked.diagnostic, blocked.diagnostic, "earlier owner exclusion must not disclose borrower liveness");
    }

    assert.deepEqual(readFileSync(repositoryMutationLeasePath(worktreeA)), parentBytes);
    assert.deepEqual(readFileSync(repositoryMutationBorrowerPath(worktreeA)), borrowerBytes);
    assert.equal(existsSync(repositoryMutationLeasePath(worktreeA, "implement")), false);
    assert.equal(admittedSibling.status, "acquired");
    assert.equal(releaseRepositoryMutationBorrower({ canonicalRepoRoot: primary, worktreeRoot: worktreeA, borrowerToken: borrower.borrower.borrowerToken }).status, "released");
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: primary, worktreeRoot: worktreeA, slot: "orchestrator", ownershipToken: parentLease.lease.ownershipToken, dependencies: deps }).status, "released");
    if (admittedSibling.status === "acquired") assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: primary, worktreeRoot: worktreeB, slot: "implement", ownershipToken: admittedSibling.lease.ownershipToken, dependencies: deps }).status, "released");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shared Git identity verifier rejects exact linked-worktree Git-dir and common-dir drift", () => {
  const root = mkdtempSync(join(tmpdir(), "pa-repository-linked-identity-"));
  const primary = join(root, "primary");
  const worktree = join(root, "worktree");
  mkdirSync(primary);
  git(["init", "-b", "develop"], primary);
  git(["config", "user.email", "test@example.com"], primary);
  git(["config", "user.name", "Test"], primary);
  writeFileSync(join(primary, "README.md"), "# identity\n");
  git(["add", "README.md"], primary);
  git(["commit", "-m", "initial"], primary);
  git(["worktree", "add", "-b", "feature/PAP-195-identity", worktree], primary);
  try {
    const gitDir = git(["rev-parse", "--path-format=absolute", "--git-dir"], worktree);
    const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], worktree);
    const admittedSnapshot = captureRepositoryGitSnapshot(worktree);
    assert.doesNotThrow(() => assertRepositoryGitIdentity(worktree, gitDir, commonDir));

    const alternateGitDir = join(root, "alternate-git-dir");
    cpSync(gitDir, alternateGitDir, { recursive: true });
    writeFileSync(join(alternateGitDir, "commondir"), `${commonDir}\n`);
    writeFileSync(join(worktree, ".git"), `gitdir: ${alternateGitDir}\n`);
    assert.throws(
      () => assertRepositoryGitIdentity(worktree, gitDir, commonDir),
      /Git directory changed after planning/,
    );
    assert.deepEqual(captureRepositoryGitSnapshot(worktree, undefined, { repositoryGitDir: gitDir, repositoryGitCommonDir: commonDir }), admittedSnapshot);

    writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
    const alternateCommonDir = join(root, "alternate-common-dir");
    cpSync(commonDir, alternateCommonDir, { recursive: true });
    writeFileSync(join(gitDir, "commondir"), `${alternateCommonDir}\n`);
    assert.throws(
      () => assertRepositoryGitIdentity(worktree, gitDir, commonDir),
      /Git common directory changed after planning/,
    );
    assert.deepEqual(captureRepositoryGitSnapshot(worktree, undefined, { repositoryGitDir: gitDir, repositoryGitCommonDir: commonDir }), admittedSnapshot);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Linux process fingerprint includes PID, boot ID, and process start ticks", () => {
  const observed = readProcessFingerprint(process.pid);
  assert.ok(observed);
  assert.equal(observed.pid, process.pid);
  assert.match(observed.startTimeTicks, /^\d+$/);
  assert.ok(observed.bootId.length > 0);
});
