import { damagePrimer } from "../../../pa-core/src/__tests__/team-instruction-fixture.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireRepositoryMutationLease, advanceParentAuthoritySnapshot, appendRegistryEvent, captureRepositoryGitSnapshot, claimReviewAuthorization, closeDb, createAgentApiApp, finalizeRepositoryMutationBorrower, getDb, getDeployPaths, getDeploymentEvents, inspectRepositoryMutationBorrower, inspectRepositoryMutationLease, publishRepositoryDirtyBorrowApproval, queryDeploymentStatus, queryDeploymentStatuses, queryReviewAuthorizationClaims, readActivityEvents, readProcessFingerprint, registerRepositoryMutationBorrower, releaseRepositoryMutationLease, repositoryGitSnapshotsEqual, repositoryMutationBorrowerPath, repositoryMutationLeasePath, runCoreCommand, transferRepositoryMutationBorrower, TicketStore, type RepositoryMutationLease, type RepositoryMutationBorrower, type RepositoryDirtyBorrowApproval, type RuntimeAdapter, type SpawnOpts, type SpawnResult } from "@pa-platform/pa-core";
import { PI_PARENT_LEASE_CAPABILITY_ENV, PiAdapter, PI_SUPERVISOR_FILE, buildPiBackgroundArgs, readPiBackgroundConfig, readPiRepositoryHandoff, redactPiProtectedReviewPrimer, writePiSupervisorOwnership, type PiBackgroundConfig } from "../adapter.js";
import { runPiBackgroundRunner } from "../background-runner.js";
import { authenticateTicketWorktreeSelection, createPiHooks, deployWithPi, selectPiReviewCandidateBeforePlanning, reservePiReviewCandidate, rereadPiReviewCandidate, withPiReviewCandidateReservation, type PiDeployDependencies, type PiReviewCandidateOperation } from "../deploy.js";
import { deploymentTaskSnapshotPath, finalizeRepositoryReview, repositoryReviewReservationPath, resolveExecutionPlan, type RepositoryReviewFinalEvidence } from "@pa-platform/pa-core";
import { TREEHOUSE_TIMEOUT_MS, MAX_TREEHOUSE_JSON_BYTES } from "../treehouse.js";
import { TreehouseClient } from "./treehouse-fixture.js";
import { seedOrdinaryTaskBaseline } from "./ordinary-task-fixture.js";
import { PI_VALIDATION_HANDOFF_FILE, type PiProtectedValidationLaunch } from "../validation-supervisor.js";
import { extractMatrixAuthority } from "../matrix-compatibility.js";
import { NIXOS_BASELINE_VERSION, NIXOS_APPROVAL_VERSION, NIXOS_TOOLS, nixosTupleDigest, type NixosBaseline, type NixosLaunchTuple } from "../nixos-prerequisites.js";
import { authorizePiReviewSelection, piMatrixAttemptStatePath, readPiMatrixStartedEvent, writePiMatrixStartedEvent, withPiReviewCandidateAtMatrixBoundary } from "../validation-launch.js";
import { resolvePiRuntimeConfig } from "../runtime-normalization.js";
import { RogueOneConfig, RogueOneConfigError, SecurityPolicyError } from "@pa-platform/pa-core";
import { PiNativeExecutionAdapter } from "../execution-native.js";
import { PiPreparedNativeAuthority } from "../prepared-native.js";
import { recordPiProcessIdentity } from "../process-identity.js";
import { collectContext, initialContextSnapshot } from "../pi-extension/context-state.js";

function consumePromptInChild(args: readonly string[], root: string): string {
  const preload = new URL("../../dist/prompt-preload.js", import.meta.url);
  return JSON.parse(execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.argv.at(-1)))", "--", ...args], {
    encoding: "utf8", maxBuffer: 20 * 1024 * 1024,
    env: { PA_DEPLOYMENT_DIR: root, NODE_OPTIONS: `--import=${preload.href}` },
  }));
}
import { collectGitContext, gitContextStatePath } from "../pi-extension/git-context-state.js";
import { PI_FOREGROUND_COMPLETION_FILE, piTerminalStatusPath, readPiForegroundCompletion, readPiTerminalStatus, writePiForegroundCompletion, writePiTerminalStatus } from "../terminal-status.js";
import { assertBuilderExclusiveRepositoryAdmission, installGitStateRecorder, type GitStateRecorder } from "../../../../test/helpers/git-state-recorder.js";

function restore(name: string, value: string | undefined): void { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const REAL_NODE = process.execPath;
const REAL_BASH = execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
const REAL_FLOCK = execFileSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).trim();
const PROTECTED_REVIEW_NODE_VERSION = "v22.23.2";
const PROTECTED_REVIEW_PNPM_VERSION = "10.28.0";
const PROTECTED_REVIEW_PI_VERSION = "0.84.4";
const APPROVED_MATRIX_ENVIRONMENT_SECTION = [
  "**Environment:**",
  "- `PA_REPO` is the exact authenticated review checkout root; runtime CWD and Git top-level equal it.",
  "- `PA_TICKET_ID=PAP-223`.",
  "- `PA_FEATURE_SHA` is the exact 40-lowercase-hex Feature SHA from the durable launch intent and equals `HEAD`.",
  "- `PA_MATRIX_SOURCE=agent-teams/requirements/artifacts/2026-09-23-pap-223-structured-validation-executor.md`.",
  "- `PA_MATRIX_AUTHORITY_SHA256` is the exact 64-lowercase-hex digest in the approved requirements header and durable approval comment.",
  "- `PA_MATRIX_APPROVAL_EVIDENCE` is the exact durable PAP-223 Sinh comment reference copied from the approved requirements header.",
  "- `CI=1`, `HOME=/home/sinh`, `LANG=C.UTF-8`, and `TZ=UTC`; `PATH` is the exact trusted-launcher-resolved value bound in the launch intent and contains the prerequisite executables. No ambient variable absent from the approved complete environment map is inherited.",
].join("\n");

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function markParentRunning(deploymentId: string): void {
  appendRegistryEvent({ deployment_id: deploymentId, team: "builder", event: "started", timestamp: new Date().toISOString(), runtime: "pi", binary: "ppa" });
}

function initializeGitRepo(path: string): void {
  mkdirSync(path);
  git(["init", "-b", "develop"], path);
  git(["config", "user.email", "test@example.com"], path);
  git(["config", "user.name", "Test"], path);
  writeFileSync(join(path, "README.md"), "# Test\n");
  git(["add", "README.md"], path);
  git(["commit", "-m", "initial"], path);
}

test("PAP-264 actual ordinary native holder relinquishes execution before independent review reservation", async () => withPiEnv(async (root) => {
  const repo = join(root, "repo"); const checkout = join(root, "candidate"); const branch = "feature/PAP-198-phase-three";
  // Ordinary custody is not a legacy-shell permission. This fixture exercises
  // reservation exclusion, with the same bounded source prerequisite as users.
  const script = "process.exit(0);\n", digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const manifest = JSON.stringify({ schemaVersion: "project-command-contract/v1", effects: ["project-read", "isolated-temp-write"], checks: [
    { id: "reservation-check", executable: realpathSync(process.execPath), argv: ["reservation-check.cjs"], environment: {}, readPaths: ["README.md"],
      prerequisites: [{ path: "reservation-check.cjs", sha256: digest(script) }], timeoutSeconds: 10, maximumOutputBytes: 1024 },
  ] });
  writeFileSync(join(repo, "reservation-check.cjs"), script); writeFileSync(join(repo, "checks.json"), manifest);
  git(["add", "reservation-check.cjs", "checks.json"], repo); git(["commit", "-m", "fixture bounded commands"], repo);
  const configPath = join(root, "config/repos.yaml");
  writeFileSync(configPath, readFileSync(configPath, "utf8") + `    projectCommands:\n      manifest: checks.json\n      sha256: ${digest(manifest)}\n`);
  const base = git(["rev-parse", "HEAD"], repo);
  git(["worktree", "add", "-b", branch, checkout, base], repo);
  writeFileSync(join(root, "tickets/PAP-198.json"), JSON.stringify({ id: "PAP-198", project: "pa-platform", title: "Isolated Phase 3", status: "implementing",
    linkedBranches: [{ repo: "pa-platform", branch, state: "materialized", baseSha: base, headSha: base, sha: base }] }));
  seedOrdinaryTaskBaseline({ ai: root, repo, repoKey: "pa-platform", ticket: "PAP-198", branch, base });
  writeFileSync(join(root, "teams/builder.yaml"), "name: builder\ndescription: fixture\nobjective: fixture\nagents: []\ndefault_mode: orchestrator\ndeploy_modes:\n  - id: orchestrator\n    label: Orchestrator\n    require_ticket: true\n");
  const authority = new PiPreparedNativeAuthority({ root: join(root, "authority"), aiUsageRoot: root,
    runtime: () => ({ sourceSha: "a".repeat(40), packageVersion: "isolated-fixture", configSha: "b".repeat(40), storeRoot: "/fixture/runtime" }) });
  let forbidden = 0; let spawns = 0; let bodyFailure: unknown;
  const treehouse = new TreehouseClient({ run: (args, cwd) => {
    assert.equal(cwd, repo);
    if (args[0] === "--version") return { status: 0, stdout: Buffer.from("v3.1.8\n"), stderr: Buffer.alloc(0) };
    if (args[0] === "status") return { status: 0, stdout: Buffer.from(JSON.stringify([{ name: "1", path: checkout, status: "leased", branch, detached: false,
      flavor: "git", lease_id: "phase-three-fixture", lease_holder: "pa:pa-platform:PAP-198", leased_at: "2026-10-17T00:00:00Z", processes: [] }])), stderr: Buffer.alloc(0) };
    forbidden++; throw new Error("unexpected checkout lifecycle effect");
  } });
  const adapter: RuntimeAdapter & { preflight(): Promise<void> } = { name: "pi", defaultModel: "", sessionFileName: "session-id-pi.txt", allocateSessionId: () => "phase-three-fixture",
    async preflight() {}, installHooks() {}, describeTools: () => ({ runtime: "pi", markdown: "fixture" }), extractActivity: () => [], resume: async () => { throw new Error("no migration"); },
    async spawn(opts) {
      spawns++; const prior = process.env; const cwd = process.cwd(); process.env = { ...prior, ...opts.env }; process.chdir(checkout);
      try {
        const directory = getDeployPaths(opts.deployId).deployDir;
        assert.equal(recordPiProcessIdentity(opts.deployId, directory, process.pid), true); opts.onPid?.(process.pid);
        const fresh = () => new PiNativeExecutionAdapter({ authority, helperDependencies: { treehouse } }).resolve({ cwd: checkout })!;
        let session = fresh();
        session.service.apply(session.actor, { action: "plan", plan: { phaseId: "phase-3", scope: "reservation exclusion", paths: ["README.md"],
          requirements: ["FR5", "FR6", "FR7"], prerequisites: [], checks: ["reservation-check"], size: "M", complexity: "high", rationale: "Actual native custody fixture; not loaded-runtime acceptance." } });
        const holder = session.observe("holder");
        session.service.apply(session.actor, { action: "select", executor: "orchestrator-direct", holder: session.actor, handover: holder });
        const selected = selectPiReviewCandidateBeforePlanning({ request: { team: "requirements", mode: "review-auto", ticket: "PAP-198", repo: "pa-platform" }, runtime: "pi", cwd: repo,
          authorizedBinding: { repoKey: "pa-platform", repoRoot: repo, ticket: "PAP-198", branch, baseSha: base, featureSha: base } }, { treehouse })!;
        const reserve = () => reservePiReviewCandidate({ checkout: selected.reviewCheckout, deploymentId: "d-264abc", authorizationId: "review-auth:11111111-1111-4111-8111-111111111111" }, { treehouse });
        const ownerPath = repositoryMutationLeasePath(checkout); const launch = readFileSync(ownerPath);
        assert.throws(reserve); assert.deepEqual(readFileSync(ownerPath), launch);
        session = fresh(); assert.equal(session.service.status(session.actor).custody.state, "orchestrator-direct");
        assert.throws(reserve, "reload must retain active exclusion");
        const inventory = session.observe("inventory");
        session.service.apply(session.actor, { action: "settle", evidence: inventory, inventory: session.inventory(inventory) });
        const idle = readFileSync(ownerPath); const reservation = reserve();
        assert.throws(() => fresh(), "source authentication excludes independent review");
        assert.deepEqual(readFileSync(ownerPath), idle);
        assert.throws(reserve, "duplicate review has zero replacement effects");
        assert.equal(finalizeRepositoryReview({ reservation: { ...reservation, reservationToken: "wrong" }, verifyTerminal: () => true, publishFinalEvidence() {} }), "mismatch");
        assert.equal(finalizeRepositoryReview({ reservation, verifyTerminal: () => true, publishFinalEvidence() {} }), "finalized");
        session = fresh(); assert.equal(session.service.status(session.actor).custody.state, "idle");
        assert.equal(inspectRepositoryMutationLease(repo, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: checkout }).lease?.preLaunchGitSnapshot.head, base);
      } catch (error) { bodyFailure = error; throw error; }
      finally { process.chdir(cwd); process.env = prior; }
      return { sessionId: opts.sessionId!, exitCode: 0, metadata: { sessionId: opts.sessionId! } };
    } };
  const result = await deployWithPi({ team: "builder", mode: "orchestrator", repo: "pa-platform", ticket: "PAP-198", timeout: 1800,
    provider: "openai-codex", model: "gpt-6.1-sol" }, adapter, undefined, { retainedRuntimeFixture: "ordinary-native-execution/v1", treehouse, preparedAuthority: authority });
  if (bodyFailure) throw bodyFailure;
  assert.equal(result.status, "success", result.reason); assert.equal(spawns, 1); assert.equal(forbidden, 0);
}));

test("review-auto rejects candidate binding drift and concurrent borrowers", async (t) => {
  const prior = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PA_|PI_|GIT_)/.test(key)));
  for (const key of Object.keys(prior)) delete process.env[key];
  const root = mkdtempSync(join(tmpdir(), "pi-review-reservation-"));
  const authorityId = "review-auth:11111111-1111-4111-8111-111111111111";
  const snapshotFiles = (dir: string): Record<string, string> => {
    const files: Record<string, string> = {};
    const walk = (path: string): void => {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) walk(child);
        else files[child] = `${statSync(child).mode}:${readFileSync(child).toString("base64")}`;
      }
    };
    walk(dir); return files;
  };
  const driftCases = ["lease-id", "lease-holder", "lease-path", "ticket-head", "ticket-base", "ticket-branch", "ticket-duplicate", "registry-root", "branch", "head", "staged", "unstaged", "untracked", "git-dir", "common-dir", "reservation-token", "reservation-missing", "reservation-insecure", "authorization", "deployment"];
  const cases = ["zero owner", "idle parent", "active direct parent", "uncertain direct custody", "active borrower", "standalone implement", "wrong-ticket parent", "wrong-path parent", "terminal parent", "stale parent",
    ...driftCases.map((drift) => `after-plan:${drift}`), ...driftCases.map((drift) => `matrix:${drift}`)];
  try {
    assert.equal(TREEHOUSE_TIMEOUT_MS, 15_000); assert.equal(MAX_TREEHOUSE_JSON_BYTES, 1024 * 1024);
    for (const [index, scenario] of cases.entries()) await t.test(scenario, () => {
      const dir = join(root, String(index)); mkdirSync(dir);
      const repo = join(dir, "repo"); const worktree = join(dir, "candidate"); initializeGitRepo(repo);
      const baseSha = git(["rev-parse", "HEAD"], repo); const branch = "feature/ALT-7-candidate";
      git(["worktree", "add", "-b", branch, worktree, baseSha], repo);
      git(["commit", "--allow-empty", "-m", "candidate"], worktree);
      const featureSha = git(["rev-parse", "HEAD"], worktree);
      const config = join(dir, "config"); const tickets = join(dir, "tickets"); mkdirSync(config); mkdirSync(tickets);
      const configBody = `config_dir: ${dir}\nrepos:\n  generic-repo:\n    path: ${repo}\n    prefix: ALT\n`;
      writeFileSync(join(config, "config.yaml"), configBody);
      process.env["PA_PLATFORM_CONFIG"] = config; process.env["PA_AI_USAGE_HOME"] = dir; process.env["PA_REGISTRY_DB"] = join(dir, "registry.db");
      const taskPath = deploymentTaskSnapshotPath(dir); writeFileSync(taskPath, "fixture-task-sentinel");
      assert.equal(process.env["PA_DEPLOYMENT_DIR"], undefined); assert.equal(process.env["PI_SESSION_ID"], undefined);
      const linked = { repo: "generic-repo", branch, state: "materialized", baseSha, headSha: featureSha, sha: featureSha };
      const ticket = { id: "ALT-7", project: "generic-repo", linkedBranches: [linked] };
      const ticketPath = join(tickets, "ALT-7.json"); writeFileSync(ticketPath, JSON.stringify(ticket));
      const row = { name: "1", path: worktree, status: "leased", flavor: "git", lease_id: "lease-7", lease_holder: "pa:generic-repo:ALT-7", leased_at: "2026-10-02T00:00:00Z", processes: [] };
      const operations: PiReviewCandidateOperation[] = [];
      const treehouse = new TreehouseClient({ run: (args, cwd) => {
        assert.deepEqual(args, ["status", "--json"]); assert.equal(cwd, repo);
        return { status: 0, stdout: Buffer.from(JSON.stringify([row])), stderr: Buffer.alloc(0) };
      } });
      const admission = { isDeploymentRunning: () => scenario !== "terminal parent" };
      const deps = { treehouse, admission, observeOperation: (operation: PiReviewCandidateOperation) => { operations.push(operation); } };
      const selected = selectPiReviewCandidateBeforePlanning({ request: { team: "requirements", mode: "review-auto", ticket: "ALT-7", repo: "generic-repo" }, runtime: "pi", cwd: repo,
        authorizedBinding: { repoKey: "generic-repo", repoRoot: repo, ticket: "ALT-7", branch, baseSha, featureSha } }, deps)!;
      const checkout = selected.reviewCheckout;
      let parentBytes: Buffer | undefined;
      let capability: string | undefined;
      const borrowerOptions = () => ({ canonicalRepoKey: "generic-repo", canonicalRepoRoot: repo, worktreeRoot: worktree,
        expectedGitDir: checkout.repositoryGitDir, expectedGitCommonDir: checkout.repositoryGitCommonDir,
        capability, parentDeploymentId: "d-111111", deploymentId: "d-333333", deploymentDirectory: dir,
        runtime: "pi" as const, team: "builder", mode: "implement", launchMode: "background" as const, ticket: "ALT-7", branch, timeoutSeconds: 60,
        dependencies: admission });
      if (scenario !== "zero owner" && scenario !== "standalone implement") {
        const owner = acquireRepositoryMutationLease({ ...borrowerOptions(), deploymentId: "d-111111", mode: "orchestrator" });
        assert.equal(owner.status, "acquired"); if (owner.status !== "acquired") assert.fail("parent not admitted"); capability = owner.lease.ownershipToken;
        const path = repositoryMutationLeasePath(worktree);
        if (["wrong-ticket parent", "wrong-path parent", "stale parent", "active direct parent", "uncertain direct custody"].includes(scenario)) {
          const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
          if (scenario === "active direct parent") data["directExecutionCustody"] = "active";
          if (scenario === "uncertain direct custody") data["directExecutionCustody"] = "private-invalid-custody-sentinel";
          if (scenario === "wrong-ticket parent") data["ticket"] = "ALT-8";
          if (scenario === "wrong-path parent") data["worktreeRoot"] = repo;
          if (scenario === "stale parent") data["processFingerprint"] = { pid: process.pid, startTimeTicks: "wrong", bootId: "wrong" };
          writeFileSync(path, JSON.stringify(data));
        }
        parentBytes = readFileSync(path);
      }
      if (scenario === "active borrower") assert.equal(registerRepositoryMutationBorrower(borrowerOptions()).status, "registered");
      if (scenario === "standalone implement") assert.equal(acquireRepositoryMutationLease(borrowerOptions()).status, "acquired");
      let matrixStarts = 0; let reviewerStarts = 0;
      const reject = (action: () => unknown) => assert.throws(action, (error: unknown) => {
        assert.ok(error instanceof Error); assert.ok(error.message.length <= 2000);
        assert.match(error.message, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
        assert.doesNotMatch(error.message, /review-auth:|reservationToken/); return true;
      });
      const reserve = () => reservePiReviewCandidate({ checkout, deploymentId: "d-222222", authorizationId: authorityId }, deps);
      const blocked = ["active direct parent", "uncertain direct custody", "active borrower", "standalone implement", "wrong-ticket parent", "wrong-path parent", "terminal parent", "stale parent"].includes(scenario);
      if (blocked) {
        const ticketBefore = readFileSync(ticketPath); const gitBefore = captureRepositoryGitSnapshot(worktree);
        const filesBefore = snapshotFiles(dir);
        reject(reserve); assert.deepEqual(snapshotFiles(dir), filesBefore, "rejection preserves all candidate, ticket, task and authority bytes");
        assert.deepEqual(readFileSync(ticketPath), ticketBefore); assert.deepEqual(captureRepositoryGitSnapshot(worktree), gitBefore);
        assert.equal(existsSync(repositoryReviewReservationPath(worktree)), false);
      } else {
        const reservation = reserve(); const reservationPath = repositoryReviewReservationPath(worktree);
        assert.equal(statSync(reservationPath).mode & 0o777, 0o600);
        const plan = resolveExecutionPlan({ request: selected.planningRequest, cwd: selected.planningCwd, runtime: "pi",
          teamConfig: { name: "requirements", description: "fixture", objective: "fixture", agents: [], default_mode: "review-auto", deploy_modes: [{ id: "review-auto", label: "Review Auto" }] },
          deploymentId: "d-222222", deploymentDir: dir, activityLogPath: join(dir, "activity.jsonl"), environment: {}, timeoutSeconds: 60 });
        assert.equal(plan.worktreeRoot, worktree); assert.equal(plan.repoRoot, repo); assert.equal(plan.repositoryAdmission.ownershipIntent, "none");
        const launch: PiProtectedValidationLaunch = { schemaVersion: "pi-protected-validation/v1", deploymentId: "d-222222",
          admission: { authorization: "consumed", matrixDigest: "verified", featureSha: "verified", approval: "verified", activeReview: "admitted", prerequisites: [] },
          validationHandoff: {}, // This test exercises only the candidate seam, not a fabricated matrix authorization.
          authority: { ticketId: "ALT-7", branch, featureSha, matrixSource: "fixture", matrixAuthoritySha256: "a".repeat(64), matrixApprovalEvidence: "fixture",
            repository: { repoKey: "generic-repo", canonicalRoot: repo, worktreeRoot: worktree }, protectedEnvironment: { PA_REPO: worktree } },
          review: { reviewDeploymentId: "d-222222", candidateHead: featureSha, prerequisiteStartedAt: "2020-01-01T00:00:00.000Z", authorizationId: authorityId, ticketId: "ALT-7", branch, featureSha, matrixSource: "fixture", matrixAuthoritySha256: "a".repeat(64), matrixApprovalEvidence: "fixture" } };
        const boundary = () => withPiReviewCandidateAtMatrixBoundary({ launch, reservation, rereadCheckout: () => rereadPiReviewCandidate(checkout, deps), dependencies: admission }, () => { matrixStarts++; reviewerStarts++; });
        if (scenario.startsWith("matrix:")) withPiReviewCandidateReservation(reservation, () => undefined, deps);
        const drift = scenario.split(":")[1];
        if (drift === "lease-id") row.lease_id = "replacement";
        if (drift === "lease-holder") row.lease_holder = "pa:generic-repo:ALT-8";
        if (drift === "lease-path") row.path = repo;
        if (drift === "ticket-head") { linked.headSha = baseSha; linked.sha = baseSha; }
        if (drift === "ticket-base") linked.baseSha = featureSha;
        if (drift === "ticket-branch") linked.branch = "feature/ALT-7-other";
        if (drift === "ticket-duplicate") ticket.linkedBranches.push({ ...linked });
        if (drift?.startsWith("ticket-")) writeFileSync(ticketPath, JSON.stringify(ticket));
        if (drift === "registry-root") writeFileSync(join(config, "config.yaml"), configBody.replace(repo, worktree));
        if (["branch", "head", "staged", "unstaged", "untracked"].includes(drift ?? "")) applyPreflightGitDrift(worktree, drift as PreflightGitDrift);
        if (drift === "git-dir" || drift === "common-dir") preparePreflightMetadataDrift(dir, worktree, drift).apply();
        if (drift === "reservation-token") { const data = JSON.parse(readFileSync(reservationPath, "utf8")) as Record<string, unknown>; data["reservationToken"] = "replacement"; writeFileSync(reservationPath, JSON.stringify(data)); }
        if (drift === "reservation-missing") rmSync(reservationPath);
        if (drift === "reservation-insecure") chmodSync(reservationPath, 0o644);
        if (drift === "authorization") launch.review.authorizationId = "review-auth:22222222-2222-4222-8222-222222222222";
        if (drift === "deployment") launch.deploymentId = "d-444444";
        const ticketBefore = readFileSync(ticketPath); const projectBefore = readFileSync(join(worktree, "README.md"));
        const reservedBefore = existsSync(reservationPath) ? readFileSync(reservationPath) : undefined;
        if (drift) {
          // Authorization/deployment are checked specifically at the protected matrix boundary.
          const filesBefore = snapshotFiles(dir);
          if (scenario.startsWith("after-plan:") && drift !== "authorization" && drift !== "deployment") reject(() => {
            withPiReviewCandidateReservation(reservation, () => undefined, deps);
            boundary();
          });
          else reject(boundary);
          assert.deepEqual(snapshotFiles(dir), filesBefore, "drift rejects without changing any fixture bytes or modes");
          assert.deepEqual(existsSync(reservationPath) ? readFileSync(reservationPath) : undefined, reservedBefore);
          assert.deepEqual(readFileSync(ticketPath), ticketBefore); assert.deepEqual(readFileSync(join(worktree, "README.md")), projectBefore);
        } else {
          const denied = registerRepositoryMutationBorrower({ ...borrowerOptions(), force: true });
          assert.equal(denied.status, "rejected"); if (denied.status === "rejected") assert.equal(denied.category, "review-reservation");
          assert.equal(acquireRepositoryMutationLease({ ...borrowerOptions(), force: true }).status, "rejected");
          reject(reserve);
          withPiReviewCandidateReservation(reservation, () => undefined, deps);
          boundary();
          assert.equal(matrixStarts, 1); assert.equal(reviewerStarts, 1);
          const published: RepositoryReviewFinalEvidence[] = [];
          const finalOptions = { reservation, verifyTerminal: () => true, publishFinalEvidence: (evidence: RepositoryReviewFinalEvidence) => { published.push(evidence); } };
          assert.equal(finalizeRepositoryReview({ ...finalOptions, reservation: { ...reservation, reservationToken: "wrong" } }), "mismatch");
          assert.equal(finalizeRepositoryReview(finalOptions), "finalized"); assert.equal(finalizeRepositoryReview(finalOptions), "absent");
          assert.equal(published.length, 1); assert.deepEqual(published[0]?.finalGitSnapshot, checkout.gitSnapshot);
          assert.equal(published[0]?.leaseDisposition, "retained"); assert.equal(row.lease_id, "lease-7");
          if (capability) assert.equal(registerRepositoryMutationBorrower(borrowerOptions()).status, "registered", "matching review finalization unblocks the idle parent's next child");
        }
      }
      if (blocked || scenario.includes(":")) { assert.equal(matrixStarts, 0); assert.equal(reviewerStarts, 0); }
      if (parentBytes) assert.deepEqual(readFileSync(repositoryMutationLeasePath(worktree)), parentBytes, "parent custody remains byte-identical");
      assert.equal(readFileSync(taskPath, "utf8"), "fixture-task-sentinel");
      assert.equal(git(["branch", "--show-current"], repo), "develop"); assert.equal(git(["rev-parse", "HEAD"], repo), baseSha);
      for (const operation of ["checkout", "branch", "linked-branch-write", "project-file-write", "slot", "permit", "mutation-lease", "matrix-start", "reviewer-start"]) {
        assert.equal(operations.filter((observed) => observed === operation).length, 0, `selector/rereads: zero ${operation}`);
      }
      closeDb();
    });
  } finally {
    closeDb(); rmSync(root, { recursive: true, force: true });
    for (const key of Object.keys(process.env).filter((key) => /^(PA_|PI_|GIT_)/.test(key))) delete process.env[key];
    for (const [key, value] of Object.entries(prior)) if (value !== undefined) process.env[key] = value;
  }
});

type PreflightGitDrift = "branch" | "head" | "staged" | "unstaged" | "untracked";
type PreflightMetadataDrift = "git-dir" | "common-dir";

function applyPreflightGitDrift(worktree: string, drift: PreflightGitDrift): void {
  switch (drift) {
    case "branch":
      git(["checkout", "-b", "feature/PAP-195-preflight-branch"], worktree);
      break;
    case "head":
      git(["commit", "--allow-empty", "-m", "preflight head drift"], worktree);
      break;
    case "staged":
      writeFileSync(join(worktree, "preflight-staged.txt"), "staged during preflight\n");
      git(["add", "preflight-staged.txt"], worktree);
      break;
    case "unstaged":
      writeFileSync(join(worktree, "README.md"), "# changed during preflight\n");
      break;
    case "untracked":
      writeFileSync(join(worktree, "preflight-untracked.txt"), "untracked during preflight\n");
      break;
  }
}

function preparePreflightMetadataDrift(root: string, worktree: string, drift: PreflightMetadataDrift): { gitDir: string; apply: () => void; restore: () => void } {
  const dotGitPath = join(worktree, ".git");
  const originalDotGit = readFileSync(dotGitPath, "utf8");
  const gitDir = git(["rev-parse", "--path-format=absolute", "--git-dir"], worktree);
  const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], worktree);
  const originalCommonPointer = readFileSync(join(gitDir, "commondir"), "utf8");
  if (drift === "git-dir") {
    const replacementGitDir = join(root, `replacement-${drift}`);
    cpSync(gitDir, replacementGitDir, { recursive: true });
    writeFileSync(join(replacementGitDir, "commondir"), `${commonDir}\n`);
    return {
      gitDir,
      apply: () => { writeFileSync(dotGitPath, `gitdir: ${replacementGitDir}\n`); },
      restore: () => { writeFileSync(dotGitPath, originalDotGit); },
    };
  }
  const replacementCommonDir = join(root, `replacement-${drift}`);
  cpSync(commonDir, replacementCommonDir, { recursive: true });
  return {
    gitDir,
    apply: () => { writeFileSync(join(gitDir, "commondir"), `${replacementCommonDir}\n`); },
    restore: () => { writeFileSync(join(gitDir, "commondir"), originalCommonPointer); },
  };
}

function withPiEnv(fn: (root: string, gitState: GitStateRecorder) => Promise<void>): Promise<void> {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PA_|PI_|GIT_)/.test(key)));
  for (const key of Object.keys(inherited)) delete process.env[key];
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  const root = mkdtempSync(join(tmpdir(), "ppa-deploy-"));
  const config = join(root, "config");
  const teams = join(root, "teams");
  const repo = join(root, "repo");
  mkdirSync(config, { recursive: true });
  mkdirSync(teams, { recursive: true });
  mkdirSync(join(root, "tickets"), { recursive: true });
  initializeGitRepo(repo);
  writeFileSync(join(config, "config.yaml"), `config_dir: ${root}\n`);
  writeFileSync(join(config, "repos.yaml"), `repos:\n  pa-platform:\n    path: ${repo}\n    description: Test repo\n    prefix: PAP\n`);
  writeFileSync(join(root, "tickets", "PAP-198.json"), JSON.stringify({ id: "PAP-198", project: "pa-platform", title: "Transition fixture" }));
  writeFileSync(join(teams, "builder.yaml"), [
    "name: builder",
    "description: Builder",
    "objective: Build",
    "agents:",
    "  - name: builder-agent",
    "    role: Builds",
    "deploy_modes:",
    "  - id: implement",
    "    label: Implement",
    "  - id: orchestrator",
    "    label: Orchestrator",
  ].join("\n") + "\n");
  writeFileSync(join(teams, "requirements.yaml"), [
    "name: requirements",
    "description: Requirements",
    "objective: Analyze",
    "agents:",
    "  - name: researcher",
    "    role: Researches",
    "deploy_modes:",
    "  - id: analyze",
    "    label: Analyze",
    // Generic startup/custody coverage is independent of unsupported analyze.
    "  - id: consult",
    "    label: Consult",
    "  - id: review-auto",
    "    label: Review Auto",
  ].join("\n") + "\n");
  const previous = Object.fromEntries(["PA_PLATFORM_CONFIG", "PA_PLATFORM_TEAMS", "PA_REGISTRY_DB", "PA_AI_USAGE_HOME", "PA_MAX_RUNTIME", "PATH", "HOME"].map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  const gitState = installGitStateRecorder(root);
  const previousCwd = process.cwd();
  process.env["PA_PLATFORM_CONFIG"] = config;
  process.env["PA_PLATFORM_TEAMS"] = teams;
  process.env["PA_REGISTRY_DB"] = join(root, "registry.db");
  process.env["PA_AI_USAGE_HOME"] = root;
  process.env["PATH"] = `${gitState.binDir}:${previous["PATH"] ?? ""}`;
  process.env["HOME"] = "/home/sinh";
  delete process.env["PA_MAX_RUNTIME"];
  process.chdir(repo);
  return fn(root, gitState).finally(() => {
    process.chdir(previousCwd);
    closeDb();
    for (const [key, value] of Object.entries(previous)) restore(key, value);
    for (const key of Object.keys(process.env)) if (/^(PA_|PI_|GIT_)/.test(key)) delete process.env[key];
    Object.assign(process.env, inherited);
    rmSync(root, { recursive: true, force: true });
  });
}

// Historical PAP-223/232/236 downstream seams retain regression coverage, but do
// not test production static admission: default CLI admission rejects these old
// authority forms. review-preflight.test.ts exercises the real pre-allocation gate.
function legacyDownstreamHooks(adapter: Parameters<typeof createPiHooks>[0], dependencies: PiDeployDependencies = {}) {
  return createPiHooks(adapter, { ...dependencies, reviewPreflight: () => ({ readiness: [], report: {
    schemaVersion: "pa-review-preflight/v1", status: "compatible", checks: [], diagnostics: [], deferredLaunchChecks: [],
  } }) });
}

interface ProtectedReviewFixtureOptions {
  baseSha?: string;
  historicalMaterializationBaseSha?: string;
  canonicalRepoKey?: string;
  environmentSection?: string;
  expectedDependencyVersion?: string;
  nodeVersion?: string;
  profile?: "current" | "nixos";
  layout?: "bold-fenced" | "plain-inline";
  omitHistoricalHeader?: boolean;
}

function prepareProtectedReview(root: string, authorizationId: string, options: ProtectedReviewFixtureOptions = {}): {
  objective: string;
  markerPath: string;
  matrixSource: string;
  matrixAuthoritySha256: string;
  matrixApprovalEvidence: string;
  branch: string;
  featureSha: string;
} {
  const primary = join(root, "repo");
  const repo = join(root, "candidate");
  const branch = "feature/PAP-198-protected-review";
  if (!existsSync(repo)) git(["worktree", "add", "-b", branch, repo], primary);
  writeFileSync(join(root, "treehouse-status.json"), JSON.stringify([{ path: repo, leased: true, lease_id: "review-lease", lease_holder: "pa:pa-platform:PAP-198" }]));
  if (!existsSync(join(repo, ".gitignore"))) {
    writeFileSync(join(repo, ".gitignore"), "node_modules/\nvalidation-completed.txt\n");
    git(["add", ".gitignore"], repo);
    git(["commit", "-m", "test dependency fixture"], repo);
  }
  mkdirSync(join(repo, "node_modules", "better-sqlite3"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "better-sqlite3", "package.json"), JSON.stringify({ name: "better-sqlite3", version: "13.0.3" }));
  const featureSha = git(["rev-parse", "HEAD"], repo);
  const baseSha = options.baseSha ?? featureSha;
  const markerPath = join(repo, "validation-completed.txt");
  const matrixSource = "agent-teams/requirements/artifacts/protected-review.md";
  const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`if(process.env.PA_REVIEW_AUTHORIZATION_ID)process.exit(91);require('node:fs').writeFileSync(${JSON.stringify(markerPath)},'validation-complete')`)}`;
  const environmentSection = (options.environmentSection ?? (options.profile === "nixos" ? ["**Environment:**",
    `- \`PA_APPROVED_BASE_SHA=${baseSha}\` — exact approved baseline.`, `- \`PA_EXPECTED_BRANCH=${branch}\` — exact branch.`,
    "- `PA_WORKTREE_ROOT` — authenticated candidate root.", "- `CI=true` — noninteractive checks."].join("\n") : APPROVED_MATRIX_ENVIRONMENT_SECTION))
      .replace("PA_TICKET_ID=PAP-223", "PA_TICKET_ID=PAP-198")
      .replace("PA_MATRIX_SOURCE=agent-teams/requirements/artifacts/2026-09-23-pap-223-structured-validation-executor.md", `PA_MATRIX_SOURCE=${matrixSource}`);
  const prerequisites = options.profile === "nixos" ? [
    `- The trusted PPA builder launcher has authenticated the PAP-198 ticket checkout, created \`${branch}\` from approved base \`${baseSha}\`, persisted launch evidence, and produced a committed candidate with a clean worktree.`,
    "- Git, Bash, Python 3, ripgrep, Nix, and `ppa` are available in the authenticated checkout.",
    "- Every declared local-path flake input exists at its recorded Git top level, full HEAD, and expected complete status; Nix daemon, upstream sources, caches, storage, and configured builders are available.",
    "- The independent review launch has a valid one-use authorization, and no review is active for the same ticket and branch.",
  ].join("\n") : [
    `- Linux \`x86_64\`; canonical repository \`${options.canonicalRepoKey ?? "pa-platform"}\`; authenticated ticket checkout on \`${branch}\`; clean tracked and untracked state; \`HEAD\` equals the launch-intent Feature SHA and descends from \`${baseSha}\`.`,
    `- Node.js \`${options.nodeVersion ?? PROTECTED_REVIEW_NODE_VERSION}\`, pnpm \`${PROTECTED_REVIEW_PNPM_VERSION}\` through Corepack, Pi \`${PROTECTED_REVIEW_PI_VERSION}\`, Git, Bash, Nix, and the repository's existing installed dependencies including \`better-sqlite3@${options.expectedDependencyVersion ?? "13.0.3"}\`.`,
    `- The approved requirements artifact exists at \`${join(root, matrixSource)}\` and its header, durable PAP-198 approval comment, launch intent, and recomputed raw matrix digest agree exactly.`,
    "- The trusted launcher has atomically consumed the one-use review authorization, rejected duplicate active review lineage, and supplied the complete explicit command environment. The authorization ID is excluded from command child environments, logs, activity progress, and ledger artifacts; it is supplied separately to the reviewer for exact objective, report, and registry agreement. No project command starts before these checks pass.",
  ].join("\n");
  let authority = [
    "### Full Validation Matrix",
    "",
    `**Matrix Source:** \`${matrixSource}\``,
    "",
    "**Prerequisites:**",
    prerequisites,
    "",
    environmentSection,
    "",
    "**Commands (run in this exact order):**",
    "",
    "1. Production launch ordering fixture:",
    "```bash",
    command,
    "```",
    "",
    "**Required Outputs and Artifacts:**",
    "- One terminal validation ledger.",
    "",
    "**Pass Criteria:**",
    "- The command exits zero before reviewer spawn.",
    "",
  ].join("\n");
  if (options.layout === "plain-inline") {
    authority = authority.replace(`**Matrix Source:** \`${matrixSource}\``, `Matrix Source:\n- \`${matrixSource}\`\n\nMatrix Authority:\n- Raw approved bytes.\n\nExecution Owner:\n- Sole independent reviewer.`)
      .replace(/\*\*([^*]+):\*\*/g, "$1:")
      .replace(`1. Production launch ordering fixture:\n\`\`\`bash\n${command}\n\`\`\``, `1. \`${command}\``)
      .replace("Required Outputs and Artifacts:\n- One terminal validation ledger.\n\n", "")
      + "Matrix Rules:\n- Stop on first failure.\n\n";
  }
  const matrixAuthoritySha256 = createHash("sha256").update(Buffer.from(authority, "utf8")).digest("hex");
  const approvalCommentId = "c-20260928124221490";
  const matrixApprovalEvidence = options.profile === "nixos" ? approvalCommentId : `PAP-198 comment ${approvalCommentId} by sinh names the exact Matrix Source and revised digest`;
  const matrixPath = join(root, matrixSource);
  mkdirSync(join(matrixPath, ".."), { recursive: true });
  writeFileSync(
    matrixPath,
    [
      "# Protected review fixture",
      "> Repository Key: pa-platform",
      "> Ticket: PAP-198",
      `> Approved Base SHA: ${baseSha}`,
      ...(options.omitHistoricalHeader ? [] : [`> Historical Materialization Base SHA: ${options.historicalMaterializationBaseSha ?? baseSha}`]),
      `> Feature Branch: ${branch}`,
      `> Matrix Authority SHA-256: ${matrixAuthoritySha256}`,
      `> Matrix Approval Evidence: ${matrixApprovalEvidence}`,
      "",
      authority + "## 13. Implementation Plan",
      "fixture",
      "",
    ].join("\n"),
  );

  const ticketPath = join(root, "tickets", "PAP-198.json");
  const ticket = JSON.parse(readFileSync(ticketPath, "utf8")) as Record<string, unknown>;
  ticket["linkedBranches"] = [{
    repo: "pa-platform", branch, state: "materialized", baseSha: options.historicalMaterializationBaseSha ?? baseSha, headSha: featureSha,
    linkedAt: "2026-09-28T00:00:00.000Z", linkedBy: "test",
  }];
  ticket["comments"] = [{
    id: approvalCommentId,
    author: "sinh",
    content: `Approval: Matrix Source ${matrixSource}. Matrix Authority SHA-256: ${matrixAuthoritySha256}.`,
    timestamp: "2026-09-28T00:00:00.000Z",
  }];
  writeFileSync(ticketPath, JSON.stringify(ticket));
  const objective = [
    "Ticket: PAP-198",
    `Branch: ${branch}`,
    `Feature SHA: ${featureSha}`,
    `Matrix Source: ${matrixSource}`,
    `Matrix Authority SHA-256: ${matrixAuthoritySha256}`,
    `Matrix Approval Evidence: ${matrixApprovalEvidence}`,
    `Review Authorization ID: ${authorizationId}`,
  ].join("\n");
  return { objective, markerPath, matrixSource, matrixAuthoritySha256, matrixApprovalEvidence, branch, featureSha };
}

test("PAP-236 both layouts resolve only unique canonical explicit materialized base provenance", async (t) => {
  for (const layout of ["bold-fenced", "plain-inline"] as const) for (const profile of ["current", "nixos"] as const) {
    await t.test(`${layout}/${profile}`, () => withPiEnv(async (root) => {
      const authorization = "review-auth:323e4567-e89b-42d3-a456-426614174000";
      const fixture = prepareProtectedReview(root, authorization, { layout, profile, omitHistoricalHeader: true });
      const baselineTransport = profile === "nixos" ? "\nPrerequisite Baseline Source: agent-teams/builder/artifacts/baseline.json\nPrerequisite Baseline SHA-256: " + "a".repeat(64) + "\nPrerequisite Baseline Approval Evidence: c-20261010000000" : "";
      const request = { team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true, objective: fixture.objective + baselineTransport };
      const repository = { repoKey: "pa-platform", repoRoot: join(root, "repo") };
      const approved = authorizePiReviewSelection(request, repository);
      assert.equal(approved.binding.baseSha, fixture.featureSha);
      const ticketPath = join(root, "tickets", "PAP-198.json");
      const original = readFileSync(ticketPath);
      const ticket = JSON.parse(original.toString()) as { linkedBranches: Array<Record<string, unknown>> };
      for (const links of [[], [...ticket.linkedBranches, ...ticket.linkedBranches], [{ ...ticket.linkedBranches[0], branch: "feature/PAP-198-other" }],
        [{ ...ticket.linkedBranches[0], state: "planned" }], [{ ...ticket.linkedBranches[0], state: undefined }], [{ ...ticket.linkedBranches[0], baseSha: "a".repeat(40) }],
        [{ ...ticket.linkedBranches[0], repo: "other" }], [...ticket.linkedBranches, { ...ticket.linkedBranches[0], branch: "feature/PAP-198-other" }]]) {
        writeFileSync(ticketPath, JSON.stringify({ ...ticket, linkedBranches: links }));
        assert.throws(() => authorizePiReviewSelection(request, repository), /historical base provenance/);
      }
      writeFileSync(ticketPath, original);
      assert.equal(queryReviewAuthorizationClaims().length, 0);
      assert.equal(existsSync(fixture.markerPath), false);
      installProtectedReviewToolFixture(root);
      const historical = git(["rev-parse", "HEAD"], join(root, "repo"));
      const explicit = prepareProtectedReview(root, authorization, { layout, profile, historicalMaterializationBaseSha: historical });
      const explicitRequest = { ...request, objective: explicit.objective + baselineTransport };
      const explicitAuthority = authorizePiReviewSelection(explicitRequest, repository);
      assert.equal(explicitAuthority.binding.baseSha, historical);
      assert.equal(explicitAuthority.binding.approvedReference.sha, explicit.featureSha);
      assert.notEqual(historical, explicit.featureSha);
      assert.ok(selectPiReviewCandidateBeforePlanning({ request: explicitRequest, runtime: "pi", cwd: join(root, "repo"), authorizedBinding: explicitAuthority.binding }));
      git(["commit", "--allow-empty", "-m", "unrelated fixture base"], join(root, "repo"));
      const unrelated = git(["rev-parse", "HEAD"], join(root, "repo"));
      for (const options of [{ historicalMaterializationBaseSha: unrelated }, { baseSha: unrelated, historicalMaterializationBaseSha: historical }]) {
        const invalid = prepareProtectedReview(root, authorization, { layout, profile, ...options });
        const invalidRequest = { ...request, objective: invalid.objective + baselineTransport };
        const authority = authorizePiReviewSelection(invalidRequest, repository);
        assert.throws(() => selectPiReviewCandidateBeforePlanning({ request: invalidRequest, runtime: "pi", cwd: join(root, "repo"), authorizedBinding: authority.binding }), /ancestry/);
      }
    }));
  }
});

test("PAP-236 legacy exact values, unknown/duplicate variables and all-or-none transport reject before launch", async () => {
  await withPiEnv(async (root) => {
    const seed = prepareProtectedReview(root, "review-auth:523e4567-e89b-42d3-a456-426614174000", { profile: "nixos" });
    const repository = { repoKey: "pa-platform", repoRoot: join(root, "repo") };
    const transport = "\nPrerequisite Baseline Source: agent-teams/builder/artifacts/baseline.json\nPrerequisite Baseline SHA-256: " + "a".repeat(64) + "\nPrerequisite Baseline Approval Evidence: c-20261010000000";
    const baseRequest = { team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true, objective: seed.objective + transport };
    for (const suffix of ["", ...transport.trim().split("\n").map((line) => `\n${line}`), transport + "\nPrerequisite Baseline SHA-256: " + "a".repeat(64)]) {
      assert.throws(() => authorizePiReviewSelection({ ...baseRequest, objective: seed.objective + suffix }, repository), /baseline transport|review objective/);
    }
    for (const replacement of ["- `CI=1`.", "- `PA_APPROVED_BASE_SHA=" + "b".repeat(40) + "`.", "- `PA_EXPECTED_BRANCH=feature/PAP-198-other`.",
      "- `NODE_ENV=test`.", "- `CI`.", "- `UNKNOWN`.", "- `PA_REVIEW_AUTHORIZATION_ID=review-auth:523e4567-e89b-42d3-a456-426614174000`.", "- `HOME=/tmp`.", "- `LANG=other`.", "- `TZ=other`."]) {
      const environmentSection = ["**Environment:**", `- \`PA_APPROVED_BASE_SHA=${seed.featureSha}\`.`, `- \`PA_EXPECTED_BRANCH=${seed.branch}\`.`, "- `PA_WORKTREE_ROOT`.", "- `CI=true`.", replacement].join("\n");
      const invalid = prepareProtectedReview(root, "review-auth:523e4567-e89b-42d3-a456-426614174000", { profile: "nixos", environmentSection });
      assert.throws(() => authorizePiReviewSelection({ ...baseRequest, objective: invalid.objective + transport }, repository), (error: Error) => {
        for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.ok(error.message.includes(label));
        assert.ok(error.message.length <= 2000); assert.doesNotMatch(error.message, /review-auth:/); return /environment/.test(error.message);
      });
    }
    assert.equal(queryReviewAuthorizationClaims().length, 0); assert.equal(existsSync(seed.markerPath), false);
  });
});

interface NixosStorageFixture {
  mode: "available" | "missing" | "low";
  calls: string[];
}

async function withNixosStorageFixture<T>(context: TestContext, root: string, run: (storage: NixosStorageFixture) => Promise<T>): Promise<T> {
  const storage: NixosStorageFixture = { mode: "available", calls: [] };
  const realStatfs = fsPromises.statfs;
  // Keep the approved /nix/store inventory and the production statfs/threshold path,
  // but service its I/O from a disposable fixture, never the host's Nix filesystem.
  const statfs = context.mock.method(fsPromises, "statfs", async (...args: Parameters<typeof fsPromises.statfs>) => {
    const location = String(args[0]);
    assert.ok([root, join(root, "candidate"), "/nix/store"].includes(location), `unexpected storage probe: ${location}`);
    assert.equal(args[1]?.bigint, true);
    storage.calls.push(location);
    if (location === "/nix/store" && storage.mode === "missing") throw Object.assign(new Error("fixture store unavailable"), { code: "ENOENT" });
    const info = await realStatfs(location === "/nix/store" ? root : args[0], args[1]);
    return location === "/nix/store" && storage.mode === "low" ? { ...info, bavail: 0n } : info;
  });
  // Production imports the named builtin export; update and restore that binding too.
  syncBuiltinESMExports();
  try { return await run(storage); }
  finally { statfs.mock.restore(); syncBuiltinESMExports(); }
}

test("PAP-236 historical isolated NixOS downstream sidecar runs probes, executor then reviewer in both layouts", async (t) => {
  for (const layout of ["bold-fenced", "plain-inline"] as const) for (const scenario of ["success", "invalid-consumer", "initial-approval-missing", "initial-storage-missing", "initial-storage-low", "final-source-drift", "final-daemon-outage", "final-receipt-drift", "final-budget-reset", "final-storage-missing", "final-storage-low"] as const) await t.test(`${layout}/${scenario}`, (context) => withPiEnv(async (root) => withNixosStorageFixture(context, root, async (storage) => {
    installProtectedReviewToolFixture(root);
    const authorizationId = "review-auth:423e4567-e89b-42d3-a456-426614174000";
    const deploymentId = scenario === "invalid-consumer" ? "d-nixos-fixture" : "d-236abc";
    const seed = prepareProtectedReview(root, authorizationId, { profile: "nixos", layout, omitHistoricalHeader: true });
    const candidate = join(root, "candidate");
    const bin = join(root, "protected-review-bin");
    const metadata = { locks: { root: "root", nodes: { root: { inputs: {} } } } };
    const config = { substituters: { value: [] }, builders: { value: "" }, store: { value: "daemon" }, "build-dir": { value: root } };
    const probeLog = join(root, "probe-calls");
    for (const [name, version] of [["python3", "Python fixture"], ["rg", "ripgrep fixture"], ["ppa", "ppa fixture"]]) {
      writeFileSync(join(bin, name!), `#!/bin/sh\n[ "$*" = --version ] || exit 64\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
    }
    writeFileSync(join(bin, "nix"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(probeLog)}\ncase "$*" in\n--version) printf '%s\\n' 'nix (Nix) fixture';;\n'flake metadata --json --no-update-lock-file --no-write-lock-file '*) printf '%s\\n' '${JSON.stringify(metadata)}';;\n'config show --json') printf '%s\\n' '${JSON.stringify(config)}';;\n'store ping --store daemon --json') printf '%s\\n' '{"url":"daemon"}';;\n*) exit 64;;\nesac\n`, { mode: 0o755 });
    const tuple: NixosLaunchTuple = { repoKey: "pa-platform", canonicalRoot: join(root, "repo"), worktreeRoot: candidate,
      ticket: "PAP-198", branch: seed.branch, featureSha: seed.featureSha, matrixSource: seed.matrixSource,
      matrixDigest: seed.matrixAuthoritySha256, matrixApprovalEvidence: seed.matrixApprovalEvidence, authorizationId, reviewDeploymentId: deploymentId };
    const environment = { PA_REPO: candidate, PA_WORKTREE_ROOT: candidate, PA_APPROVED_BASE_SHA: seed.featureSha, PA_EXPECTED_BRANCH: seed.branch,
      PA_TICKET_ID: "PAP-198", PA_FEATURE_SHA: seed.featureSha, PA_MATRIX_SOURCE: seed.matrixSource, PA_MATRIX_AUTHORITY_SHA256: seed.matrixAuthoritySha256,
      PA_MATRIX_APPROVAL_EVIDENCE: seed.matrixApprovalEvidence, CI: "true", HOME: "/home/sinh", LANG: "C.UTF-8", TZ: "UTC", PATH: bin };
    const versions: Record<string, string> = { git: execFileSync(REAL_GIT, ["--version"], { encoding: "utf8" }).trim(), bash: "GNU bash, fixture",
      python3: "Python fixture", rg: "ripgrep fixture", nix: "nix (Nix) fixture", ppa: "ppa fixture" };
    const storagePaths = [candidate, "/nix/store", root].sort();
    const baseline: NixosBaseline = { schemaVersion: NIXOS_BASELINE_VERSION, tuple, environment, localInputs: [],
      tools: NIXOS_TOOLS.map((name) => ({ name, executable: join(bin, name), version: versions[name]! })),
      inventory: { localInputs: [], upstreams: [], caches: [], builders: [], daemon: "daemon", storage: storagePaths },
      storage: storagePaths.map((path) => ({ path, minimumFreeBytes: 1 })) };
    const source = "agent-teams/builder/artifacts/nixos-baseline.json";
    mkdirSync(join(root, "agent-teams/builder/artifacts"), { recursive: true });
    const bytes = JSON.stringify(baseline);
    writeFileSync(join(root, source), bytes, { mode: 0o600 });
    const digest = createHash("sha256").update(bytes).digest("hex");
    const approvalEvidence = "c-20261010000000";
    const ticketPath = join(root, "tickets/PAP-198.json");
    const ticket = JSON.parse(readFileSync(ticketPath, "utf8")) as { comments: Array<Record<string, string>> };
    ticket.comments.push({ id: approvalEvidence, author: "sinh", timestamp: "2026-10-10T00:00:00.000Z", content: JSON.stringify({ schemaVersion: NIXOS_APPROVAL_VERSION, source, digest, tupleDigest: nixosTupleDigest(tuple) }) });
    writeFileSync(ticketPath, JSON.stringify(ticket));
    const request = { team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: `${seed.objective}\nPrerequisite Baseline Source: ${source}\nPrerequisite Baseline SHA-256: ${digest}\nPrerequisite Baseline Approval Evidence: ${approvalEvidence}` };
    const deployDir = getDeployPaths(deploymentId).deployDir;
    const path = join(deployDir, PI_VALIDATION_HANDOFF_FILE);
    let reviewers = 0;
    let runtimeStarts = 0;
    let completion: Promise<void> | undefined;
    let removedApproval = false;
    if (scenario === "initial-storage-missing") storage.mode = "missing";
    if (scenario === "initial-storage-low") storage.mode = "low";
    process.env["AMBIENT_SECRET"] = "must-not-inherit";
    const adapter = new PiAdapter({ cwd: candidate, env: process.env, versionProbe: () => "0.84.4", nativeRegistryProbe: () => undefined,
      supervision: { launchBackgroundRunner: ((_runnerPath, configPath) => {
        runtimeStarts++;
        const runnerConfig = readPiBackgroundConfig(configPath);
        assert.equal(runnerConfig.deploymentId, deploymentId, "separately approved prospective consumer is used, not a random substitute");
        const launch = JSON.parse(readFileSync(path, "utf8")) as PiProtectedValidationLaunch;
        assert.deepEqual((launch.validationHandoff as { manifest: { environment: unknown } }).manifest.environment, environment);
        assert.equal(launch.historicalBaseProvenance, "materialized-ticket-link");
        assert.equal(launch.admission.prerequisites.every((clause) => clause.status === "verified"), true);
        assert.equal(existsSync(seed.markerPath), false);
        assert.equal(statSync(path).mode & 0o777, 0o600);
        assert.doesNotMatch(readFileSync(configPath, "utf8"), /review-auth:/);
        process.env["PA_REPO"] = candidate; process.env["PA_WORKTREE_ROOT"] = candidate;
        if (scenario === "final-budget-reset") writeFileSync(path, JSON.stringify({ ...launch, prerequisiteBudgetStartedMs: Number(process.hrtime.bigint() / 1_000_000n) }));
        if (scenario === "final-source-drift") writeFileSync(join(root, source), `${bytes}\n`);
        if (scenario === "final-daemon-outage") writeFileSync(join(bin, "nix"), readFileSync(join(bin, "nix"), "utf8").replace("'{\"url\":\"daemon\"}'", "'{\"url\":\"other\"}'"));
        if (scenario === "final-receipt-drift") getDb().prepare("UPDATE review_authorization_claims SET active = 0 WHERE deployment_id = ?").run(deploymentId);
        if (scenario === "final-storage-missing") storage.mode = "missing";
        if (scenario === "final-storage-low") storage.mode = "low";
        const reviewer = new BackgroundDeploymentProcess(99_002);
        completion = runPiBackgroundRunner(runnerConfig, { supervision: { spawnProcess: (() => reviewer as never) as never, onSpawn: () => {
          reviewers++; assert.equal(readFileSync(seed.markerPath, "utf8"), "validation-complete"); queueMicrotask(() => reviewer.emit("close", 0));
        } } });
        return new BackgroundDeploymentProcess(99_001) as never;
      }) as never } });
    const hooks = legacyDownstreamHooks(adapter, { observeReviewOperation: (operation) => {
      if (scenario === "initial-approval-missing" && operation === "ticket-read" && !removedApproval) {
        removedApproval = true; ticket.comments.pop(); writeFileSync(ticketPath, JSON.stringify(ticket));
      }
    } });
    const result = await hooks.deploy!({ ...request, timeout: 60 });
    if (completion) await completion;
    delete process.env["AMBIENT_SECRET"];
    if (scenario === "invalid-consumer") {
      assert.equal(result.status, "failed");
      assert.equal(result.deploymentId, undefined);
      assert.match(result.reason ?? "", /reservation identity d- followed by six lowercase hexadecimal characters/);
      for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.ok(result.reason?.includes(label));
      assert.ok(result.reason!.length <= 2000); assert.doesNotMatch(result.reason!, /review-auth:/);
      assert.equal(runtimeStarts, 0); assert.equal(reviewers, 0); assert.equal(existsSync(seed.markerPath), false);
      assert.equal(existsSync(deployDir), false); assert.equal(existsSync(repositoryReviewReservationPath(candidate)), false);
      assert.equal(queryReviewAuthorizationClaims().length, 0); assert.deepEqual(getDeploymentEvents(deploymentId), []);
      return;
    }
    assert.equal(result.deploymentId, deploymentId, result.reason);
    if (scenario === "initial-approval-missing" || scenario === "initial-storage-missing" || scenario === "initial-storage-low") {
      assert.equal(result.status, "failed"); assert.match(result.reason ?? "", scenario === "initial-approval-missing" ? /durable approvals/ : /Source: storage/);
      if (scenario === "initial-storage-low") assert.match(result.reason ?? "", /below explicit approved free-byte threshold/);
      assert.equal(runtimeStarts, 0); assert.equal(reviewers, 0); assert.equal(existsSync(seed.markerPath), false);
      assert.equal(queryReviewAuthorizationClaims().length, 1, "failed observation preserves consumed one-use receipt");
      assert.equal(existsSync(path), false); return;
    }
    assert.equal(runtimeStarts, 1, result.reason);
    if (scenario !== "success") {
      assert.equal(reviewers, 0); assert.equal(existsSync(seed.markerPath), false);
      assert.equal(queryDeploymentStatus(deploymentId)?.status, "crashed");
      assert.equal(existsSync(join(deployDir, "validation-evidence/ledger.json")), false);
      assert.equal(existsSync(path), false);
      const summary = getDeploymentEvents(deploymentId).find((event) => event.event === "crashed")?.summary ?? "";
      for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.ok(summary.includes(label));
      assert.ok(summary.length <= 2000); assert.doesNotMatch(summary, /review-auth:/);
      if (scenario === "final-storage-missing" || scenario === "final-storage-low") assert.match(summary, /Source: storage/);
      if (scenario === "final-storage-low") assert.match(summary, /below explicit approved free-byte threshold/);
      return;
    }
    assert.equal(reviewers, 1);
    assert.equal(queryDeploymentStatus(deploymentId)?.status, "success");
    const ledger = readFileSync(join(deployDir, "validation-evidence/ledger.json"), "utf8");
    assert.doesNotMatch(ledger, /review-auth:|must-not-inherit/);
    assert.equal(JSON.parse(ledger).result, "passed");
    assert.ok(readFileSync(probeLog, "utf8").split("store ping").length >= 5, "initial and immediate final observations ran on both sides of protected handoff");
    assert.ok(storage.calls.filter((location) => location === "/nix/store").length >= 4, "fixture store is probed initially and immediately before execution on both sides of handoff");
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(repositoryReviewReservationPath(candidate)), false);
    assert.equal(createHash("sha256").update(extractMatrixAuthority(readFileSync(join(root, seed.matrixSource)))).digest("hex"), seed.matrixAuthoritySha256);
    const observations = readFileSync(join(deployDir, "nixos-prerequisite-observations.jsonl"), "utf8");
    assert.doesNotMatch(observations, /review-auth:|authorizationId|must-not-inherit/);
    const beforeReplay = getDeploymentEvents(deploymentId);
    const replay = await hooks.deploy!({ ...request, timeout: 60 });
    assert.equal(replay.status, "failed"); assert.match(replay.reason ?? "", /durable history/);
    assert.equal(runtimeStarts, 1); assert.equal(reviewers, 1);
    assert.deepEqual(getDeploymentEvents(deploymentId), beforeReplay, "same approved prospective ID never overwrites historical events");
  })));
});

function installProtectedReviewToolFixture(root: string): void {
  const bin = join(root, "protected-review-bin");
  mkdirSync(bin, { recursive: true });
  const scripts: Record<string, string> = {
    node: `#!/bin/sh\nif [ "$#" -eq 1 ] && [ "$1" = --version ]; then printf '%s\\n' '${PROTECTED_REVIEW_NODE_VERSION}'; exit 0; fi\nexec ${JSON.stringify(REAL_NODE)} "$@"\n`,
    corepack: `#!/bin/sh\nif [ "$#" -eq 2 ] && [ "$1" = pnpm ] && [ "$2" = --version ]; then printf '%s\\n' '${PROTECTED_REVIEW_PNPM_VERSION}'; exit 0; fi\nexit 64\n`,
    pi: `#!/bin/sh\nif [ "$#" -eq 1 ] && [ "$1" = --version ]; then printf '%s\\n' '${PROTECTED_REVIEW_PI_VERSION}'; exit 0; fi\nexit 64\n`,
    git: `#!/bin/sh\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`,
    flock: `#!/bin/sh\nexec ${JSON.stringify(REAL_FLOCK)} "$@"\n`,
    bash: `#!/bin/sh\nif [ "$#" -eq 1 ] && [ "$1" = --version ]; then printf '%s\\n' 'GNU bash, fixture'; exit 0; fi\nexec ${JSON.stringify(REAL_BASH)} "$@"\n`,
    nix: "#!/bin/sh\nif [ \"$#\" -eq 1 ] && [ \"$1\" = --version ]; then printf '%s\\n' 'nix (Nix) fixture'; exit 0; fi\nexit 64\n",
    treehouse: `#!/bin/sh\nif [ "$*" = "--version" ]; then printf 'v3.1.8\\n'; exit 0; fi\n[ "$*" = "status --json" ] || exit 64\nexec ${JSON.stringify(REAL_NODE)} -e ${JSON.stringify(`const fs=require('node:fs'); fs.appendFileSync(${JSON.stringify(join(root, "treehouse-calls"))},'status\\n'); process.stdout.write(fs.readFileSync(${JSON.stringify(join(root, "treehouse-status.json"))}))`)}\n`,
  };
  for (const [name, script] of Object.entries(scripts)) {
    const path = join(bin, name);
    writeFileSync(path, script);
    chmodSync(path, 0o755);
  }
  process.env["PATH"] = bin;
}

function stubAdapter(options: { preflight?: () => Promise<void>; result?: (sessionId: string) => SpawnResult | Promise<SpawnResult>; onInstall?: (plan: SpawnOpts["executionPlan"]) => void; onSpawn?: (opts: SpawnOpts) => void; onResume?: (opts: SpawnOpts) => void; onDescribe?: () => void }): RuntimeAdapter & { preflight(): Promise<void>; allocateSessionId(): string } {
  const result = (sessionId: string) => options.result?.(sessionId) ?? { sessionId, exitCode: 0, metadata: { sessionId } };
  return {
    name: "pi",
    defaultModel: "",
    sessionFileName: "session-id-pi.txt",
    preflight: options.preflight ?? (async () => {}),
    allocateSessionId: () => "authoritative-session-id",
    installHooks(_dir, config) { options.onInstall?.(config.executionPlan); },
    spawn(opts) { options.onSpawn?.(opts); return result(opts.sessionId ?? ""); },
    resume(opts) { options.onResume?.(opts); return result(opts.sessionId); },
    extractActivity() { return []; },
    describeTools() { options.onDescribe?.(); return { runtime: "pi", markdown: "stub" }; },
  };
}

test("Pi strict mode entry rejects retired/unknown/default, force, resume and inherited child before all effects", async () => {
  await withPiEnv(async (root, gitState) => {
    const effects: string[] = [];
    const adapter = stubAdapter({ preflight: async () => { effects.push("preflight"); }, onInstall: () => effects.push("hooks"),
      onDescribe: () => effects.push("tools"), onSpawn: () => effects.push("spawn"), onResume: () => effects.push("resume") });
    const dependencies: PiDeployDependencies = { observeOperation: (operation) => effects.push(operation),
      treehouse: new TreehouseClient({ run: () => { effects.push("treehouse"); throw new Error("forbidden"); } }),
      queryParentDeploymentStatus: () => { effects.push("parent-query"); return null; } };
    const snapshots = (): Record<string, string> => {
      const files: Record<string, string> = {};
      const walk = (dir: string): void => { for (const item of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, item.name); if (item.isDirectory()) walk(path); else files[path] = readFileSync(path).toString("base64");
      } }; walk(root); return files;
    };
    const inherited = { PA_TEAM: "builder", PA_MODE: "orchestrator", PA_DEPLOYMENT_ID: "d-111111", PA_DEPLOYMENT_DIR: join(root, "parent"), PA_REPO: process.cwd(), PA_TICKET_ID: "PAP-198" };
    for (const child of [false, true]) await withInheritedEnvironment(child ? inherited : {}, async () => {
      for (const request of [
        { mode: "implement" }, { mode: "implement", force: true }, { mode: "implement", resume: "d-111111", force: true },
        { mode: "implement", background: true }, { mode: "private-sentinel" }, { mode: "x".repeat(5000) }, {},
      ]) {
        writeFileSync(join(root, "teams", "builder.yaml"), ["name: builder", "description: fixture", "objective: Build", "agents: []",
          `default_mode: ${Object.keys(request).length ? "orchestrator" : "private-sentinel"}`, "deploy_modes:", "  - id: orchestrator", "    label: Orchestrator"].join("\n"));
        const before = snapshots();
        const result = await deployWithPi({ team: "builder", ticket: "PAP-198", ...request }, adapter, undefined, dependencies);
        assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined); assert.equal(result.mode, null);
        assert.match(result.reason!, /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
        assert.ok(result.reason!.length <= 2000); assert.doesNotMatch(result.reason!, /private-sentinel|x{50}|d-111111/);
        assert.deepEqual(snapshots(), before, "mode gate creates no workspace, registry, lease, ticket, branch or project changes");
        const preflight = await createPiHooks(adapter, dependencies).deployPreflight!({ team: "builder", ...request });
        assert.match(preflight!.reason, /deployment mode selection rejected/);
      }
    });
    assert.deepEqual(effects, []); assert.deepEqual(gitState.readCommands(), []);
    writeFileSync(join(root, "teams", "builder.yaml"), ["name: builder", "description: fixture", "objective: Build", "agents: []",
      "default_mode: orchestrator", "deploy_modes:", "  - id: orchestrator", "    label: Orchestrator"].join("\n"));
    appendRegistryEvent({ deployment_id: "d-222222", team: "builder", mode: "implement", runtime: "pi", event: "started", timestamp: new Date().toISOString() });
    const history = getDeploymentEvents("d-222222");
    for (const mode of [undefined, "orchestrator"]) {
      const result = await deployWithPi({ team: "builder", ...(mode ? { mode } : {}), resume: "d-222222", force: true }, adapter, undefined, dependencies);
      assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
      assert.match(result.reason!, /deployment mode selection rejected/);
    }
    assert.deepEqual(getDeploymentEvents("d-222222"), history, "historical implement remains readable and unchanged");
    assert.deepEqual(effects, []); assert.deepEqual(gitState.readCommands(), []);
    assert.equal(existsSync(join(root, "deployments")), false);
    // Valid exact/default and separately configured legacy selections remain launchable.
    for (const id of ["orchestrator", "implement"]) {
      writeFileSync(join(root, "teams", "builder.yaml"), ["name: builder", "description: fixture", "objective: Build", "agents: []",
        `default_mode: ${id}`, "deploy_modes:", `  - id: ${id}`, "    label: Selected"].join("\n"));
      const selected: string[] = [];
      const result = await deployWithPi({ team: "builder", dryRun: true }, stubAdapter({ onDescribe: () => selected.push(id) }));
      assert.equal(result.status, "pending", result.reason); assert.deepEqual(selected, [id]);
      assert.match(readFileSync(join(root, "deployments", result.deploymentId!, "primer.md"), "utf8"), new RegExp(`mode: ${id}`));
    }
  });
});

test("Pi generic deployment refuses native auto-draft before allocation or adapter effects", async () => {
  await withPiEnv(async (root, gitState) => {
    writeFileSync(join(root, "teams", "requirements.yaml"), ["name: requirements", "description: fixture", "objective: Draft", "agents: []",
      "default_mode: auto-draft", "deploy_modes:", "  - id: auto-draft", "    label: Native draft"].join("\n"));
    const effects: string[] = [];
    const adapter = stubAdapter({ preflight: async () => { effects.push("preflight"); }, onInstall: () => effects.push("hooks"), onDescribe: () => effects.push("tools"), onSpawn: () => effects.push("spawn"), onResume: () => effects.push("resume") });
    for (const selection of [{ mode: "auto-draft" }, {}, { mode: "auto-draft", force: true, background: true }, { mode: "auto-draft", dryRun: true }]) {
      const request = { team: "requirements", ticket: "PAP-198", ...selection };
      const result = await deployWithPi(request, adapter);
      assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined); assert.match(result.reason!, /^Draft not started:/);
      const preflight = await createPiHooks(adapter).deployPreflight!(request);
      assert.equal(preflight?.reason, result.reason);
    }
    assert.deepEqual(effects, []); assert.deepEqual(gitState.readCommands(), []);
    assert.equal(existsSync(join(root, "deployments")), false);
    assert.equal(existsSync(join(root, "registry.db")), false);
  });
});

test("Pi rejects opaque unsupported resume files before allocation, hooks or preflight", async () => {
  await withPiEnv(async (root) => {
    const id = "d-abcdef";
    const dir = join(root, "deployments", id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "session-id-unsupported-synthetic.txt");
    const original = Buffer.from("opaque-history\n");
    writeFileSync(path, original);
    let effects = 0;
    const adapter = stubAdapter({ preflight: async () => { effects++; }, onInstall: () => { effects++; }, onSpawn: () => { effects++; }, onResume: () => { effects++; }, onDescribe: () => { effects++; } });
    appendRegistryEvent({ deployment_id: id, team: "requirements", mode: "consult", runtime: "unsupported-synthetic", event: "started", timestamp: "2026-11-24T00:00:00Z" });
    const history = getDeploymentEvents(id);
    const result = await deployWithPi({ team: "requirements", mode: "consult", resume: id }, adapter);
    assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
    assert.match(result.reason ?? "", /Session not resumed|runtime is retired|only an explicit supported runtime|does not match the launching adapter/);
    assert.doesNotMatch(result.reason ?? "", /\buse ['`]?\S+ deploy --resume/);
    assert.equal(effects, 0);
    assert.deepEqual(readFileSync(path), original);
    assert.deepEqual(readdirSync(join(root, "deployments")), [id]);
    assert.deepEqual(getDeploymentEvents(id), history, "runtime rejection preserves the qualifying native record");
    assert.equal(queryDeploymentStatuses().length, 1);
  });
});

test("early inherited resume rejection preserves the bounded admission diagnostic without allocation", async () => {
  await withPiEnv(async (root) => {
    process.env["PA_TEAM"] = "builder"; process.env["PA_MODE"] = "orchestrator";
    process.env["PA_DEPLOYMENT_ID"] = "d-111111";
    process.env["PA_DEPLOYMENT_DIR"] = join(root, "parent");
    let effects = 0;
    const result = await deployWithPi({ team: "builder", mode: "implement", resume: "d-ffffff" }, stubAdapter({ preflight: async () => { effects++; }, onSpawn: () => { effects++; }, onInstall: () => { effects++; } }));
    assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
    for (const field of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.ok(result.reason?.includes(field));
    assert.ok(result.reason!.length <= 2000); assert.equal(effects, 0);
    assert.equal(existsSync(join(root, "registry.db")), false);
    assert.equal(existsSync(join(root, "deployments")), false);
  });
});

test("retained adapter rejects invalid selection and opaque recorded runtime before effects", async () => {
  const supplied: unknown = JSON.parse(process.env["PA_RETIRED_RUNTIME_CASES"] ?? "[]");
  assert.ok(Array.isArray(supplied) && supplied.every((value) => typeof value === "string" && value !== "pi" && value !== "opencode"));
  for (const runtime of ["unsupported-synthetic", "opencode", "claudecode", ...supplied]) await withPiEnv(async (root) => {
    let effects = 0;
    const adapter = stubAdapter({ preflight: async () => { effects++; }, onInstall: () => { effects++; }, onSpawn: () => { effects++; }, onResume: () => { effects++; }, onDescribe: () => { effects++; } });
    for (const [request, selected] of [[{ team: "requirements", runtime }, adapter], [{ team: "requirements" }, { ...adapter, name: runtime }]] as const) {
      const result = await deployWithPi(request as never, selected as RuntimeAdapter);
      assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
      assert.match(result.reason ?? "", /Session not resumed|runtime is retired|only an explicit supported runtime|does not match the launching adapter/);
    }
    const id = "d-abcdef"; const dir = join(root, "deployments", id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, adapter.sessionFileName); writeFileSync(path, "opaque-session\n");
    appendRegistryEvent({ deployment_id: id, team: "requirements", event: "started", timestamp: "2020-01-01T00:00:00Z", runtime });
    const before = getDeploymentEvents(id);
    const result = await deployWithPi({ team: "requirements", resume: id }, adapter);
    assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
    assert.match(result.reason ?? "", /Session not resumed|runtime is retired|only an explicit supported runtime|does not match the launching adapter/);
    assert.doesNotMatch(result.reason ?? "", /\buse ['`]?\S+ deploy --resume/);
    assert.equal(effects, 0); assert.deepEqual(getDeploymentEvents(id), before);
    closeDb();
    const registryBefore = readFileSync(join(root, "registry.db"));
    assert.equal((await deployWithPi({ team: "requirements", resume: id }, adapter)).status, "failed");
    assert.deepEqual(readFileSync(join(root, "registry.db")), registryBefore, "cold resume inspection never migrates historical records");
    assert.equal(readFileSync(path, "utf8"), "opaque-session\n");
    assert.deepEqual(readdirSync(join(root, "deployments")), [id]);
  });
});

test("PAP-349 public Pi handlers preserve fixed required-policy guidance without wrapping or runtime effects", async (t) => {
  // Fresh-process packaging tests exercise the real missing/invalid loader. Here
  // the typed owner failure isolates its propagation through both public seams.
  for (const category of ["unavailable", "invalid"] as const) await withPiEnv(async (root) => {
    writeRogueOneTeamConfig(root);
    const expected = new SecurityPolicyError(category).message;
    let effects = 0;
    const adapter = stubAdapter({ preflight: async () => { effects++; }, onInstall: () => { effects++; }, onSpawn: () => { effects++; }, onResume: () => { effects++; } });
    try {
      t.mock.method(RogueOneConfig, "capture", () => { throw new RogueOneConfigError("policy", new SecurityPolicyError(category)); });
      const result = await deployWithPi({ team: "rogue-one", mode: "direct" }, adapter);
      assert.equal(result.status, "failed"); assert.equal(result.reason, expected); assert.equal(effects, 0);
      t.mock.restoreAll();
      const id = "d-349aaa";
      appendRegistryEvent({ deployment_id: id, event: "started", timestamp: new Date().toISOString(), team: "rogue-one", mode: "direct", rogue_one: true, runtime: "pi", binary: "ppa" });
      t.mock.method(RogueOneConfig, "resume", () => { throw new RogueOneConfigError("policy", new SecurityPolicyError(category)); });
      const stopped = await createPiHooks(adapter).deployPreflight!({ team: "rogue-one", mode: "direct", resume: id });
      assert.equal(stopped?.reason, expected); assert.equal(effects, 0);
      assert.ok(expected.length <= 2000);
      for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.equal(expected.split(label).length - 1, 1);
    } finally { t.mock.restoreAll(); }
  });
});

function writeRogueOneTeamConfig(root: string): void {
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "skills/global/rogue-fixture"), { recursive: true });
  writeFileSync(join(root, "docs/shared.md"), "Rogue shared guide fixture");
  writeFileSync(join(root, "docs/agent.md"), "Rogue selected agent fixture");
  writeFileSync(join(root, "skills/global/rogue-fixture/SKILL.md"), "Rogue selected skill fixture\n[Support](support.md)");
  writeFileSync(join(root, "skills/global/rogue-fixture/support.md"), "Original skill support fixture");
  writeFileSync(join(root, "teams", "rogue-one.yaml"), [
    "name: rogue-one",
    "description: configured team fixture",
    "default_mode: direct",
    "objective: configured objective fixture",
    "global_docs: [docs/shared.md]",
    "agents:",
    "  - name: selected-agent",
    "    role: selected role",
    "    instruction: docs/agent.md",
    "    skill: rogue-fixture",
    "  - name: unselected-agent",
    "    role: unselected role",
    "    instruction: docs/missing-unselected.md",
    "deploy_modes:",
    "  - id: direct",
    "    label: Direct",
    "    mode_type: interactive",
    "    agents: [selected-agent]",
    "    global_docs: [docs/shared.md]",
    "    skills: [{name: rogue-fixture, inject-as: reference}]",
    "    provider: openai",
    "    model: openai/gpt-6.2-sol",
    "    require_ticket: false",
    "  - id: alternative",
    "    label: Alternative",
    "    mode_type: interactive",
    "    agents: []",
    "    provider: openai",
    "    model: openai/gpt-6.1-sol",
  ].join("\n"));
}

function assertTimeoutMetadata(opts: SpawnOpts, timeoutSeconds: number): void {
  assert.equal(opts.executionPlan?.timeoutSeconds, timeoutSeconds);
  assert.equal(opts.env?.PA_MAX_RUNTIME, String(timeoutSeconds));
  const primer = readFileSync(opts.primerPath, "utf8");
  assert.equal(primer.match(new RegExp(`^timeout_seconds: ${timeoutSeconds}$`, "gm"))?.length, 1);
  assert.match(primer, new RegExp(`^  PA_MAX_RUNTIME: ${timeoutSeconds}$`, "m"));
  assert.equal(getDeploymentEvents(opts.deployId)[0]?.effective_timeout_seconds, timeoutSeconds);
}

class ForegroundDeploymentPty extends EventEmitter {
  readonly writes: string[] = [];
  readonly signals: string[] = [];
  private onDataHandler?: (data: string) => void;
  private onExitHandler?: (event: { exitCode: number; signal: number }) => void;
  constructor(private readonly onQuit: () => void, readonly pid = 77_001, private readonly onKill: (signal: string) => void = () => {}) { super(); }
  write(data: string): void { this.writes.push(data); if (data === "/quit\n") this.onQuit(); }
  resize(): void {}
  kill(signal?: string): void { const value = signal ?? ""; this.signals.push(value); this.onKill(value); }
  onData(handler: (data: string) => void): void { this.onDataHandler = handler; }
  onExit(handler: (event: { exitCode: number; signal: number }) => void): void { this.onExitHandler = handler; }
  emitData(data: string): void { this.onDataHandler?.(data); }
  emitExit(exitCode: number): void { this.onExitHandler?.({ exitCode, signal: 0 }); }
}

class ForegroundDeploymentInput extends Readable {
  readonly isTTY = true;
  isRaw = false;
  _read(): void {}
  setRawMode(raw: boolean): this { this.isRaw = raw; return this; }
}

class BackgroundDeploymentProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  constructor(readonly pid: number) { super(); }
  unref(): void {}
}

function nextTick(): Promise<void> { return new Promise((resolve) => setImmediate(resolve)); }

const inheritedEnvironmentKeys = [PI_PARENT_LEASE_CAPABILITY_ENV, "PA_DEPLOYMENT_ID", "PA_DEPLOYMENT_DIR", "PA_TEAM", "PA_MODE", "PA_REPO", "PA_TICKET_ID"] as const;
async function withInheritedEnvironment(values: Partial<Record<(typeof inheritedEnvironmentKeys)[number], string>>, fn: () => Promise<void>): Promise<void> {
  const previous = Object.fromEntries(inheritedEnvironmentKeys.map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  for (const key of inheritedEnvironmentKeys) {
    const value = values[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  try { await fn(); }
  finally { for (const [key, value] of Object.entries(previous)) restore(key, value); }
}

function within<T>(promise: Promise<T>, milliseconds: number, message: string | (() => string)): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(typeof message === "string" ? message : message())), milliseconds);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

async function startHeldOrchestrator(ticket = "PAP-198"): Promise<{
  opts: SpawnOpts;
  release: () => void;
  result: Promise<Awaited<ReturnType<typeof deployWithPi>>>;
}> {
  let opts: SpawnOpts | undefined;
  let release!: () => void;
  const held = new Promise<SpawnResult>((resolveResult) => {
    release = () => resolveResult({ sessionId: "authoritative-session-id", exitCode: 0, metadata: { sessionId: "authoritative-session-id" } });
  });
  const result = deployWithPi({ team: "builder", mode: "orchestrator", ticket, timeout: 60 }, stubAdapter({
    onSpawn: (spawnOpts) => { opts = spawnOpts; },
    result: () => held,
  }));
  await within((async () => { while (!opts) await nextTick(); })(), 10_000, "orchestrator did not reach spawn");
  return { opts: opts!, release, result };
}

test("ppa rogue-one reaches the hook/spawn seam with captured configured content and native exception", async () => {
  await withPiEnv(async (root, gitState) => {
    writeRogueOneTeamConfig(root);
    let installedPlan: SpawnOpts["executionPlan"];
    let spawned: SpawnOpts | undefined;
    const adapter = stubAdapter({
      onInstall: (plan) => { installedPlan = plan; },
      onSpawn: (opts) => { spawned = opts; },
    });
    const warnings: string[] = [];
    const result = await deployWithPi({ team: "rogue-one", mode: "direct", repo: "pa-platform", objective: "Direct work" }, adapter, { stderr: (line) => warnings.push(line) });
    assert.equal(result.status, "success");
    assert.equal(result.mode, "direct");
    assert.equal(installedPlan, spawned?.executionPlan);
    assert.equal(spawned?.executionPlan?.rogue_one, true);
    assert.equal(spawned?.executionPlan?.invocation_channel, "cli");
    assert.equal(spawned?.env.PA_ROGUE_ONE, "1");
    assert.equal(spawned?.executionPlan?.repositoryAdmission.access, "non-locking");
    assert.equal(spawned?.executionPlan?.repositoryAdmission.ownershipIntent, "none");
    assert.equal(gitState.readCommands().some((args) => args[0] === "status"), false);
    assert.match(readFileSync(spawned!.primerPath, "utf8"), /GENERAL SESSION ACTIVE/);
    const primer = readFileSync(spawned!.primerPath, "utf8");
    assert.match(primer, /configured objective fixture/); assert.match(primer, /Rogue selected agent fixture/); assert.match(primer, /Rogue selected skill fixture/);
    assert.match(primer, /## Evidence Routes\nIf a managed check or phase report is unavailable/);
    assert.match(primer, /separate file save or product evidence producer/);
    assert.doesNotMatch(primer, /unselected role|missing-unselected/);
    assert.equal(primer.split("Rogue shared guide fixture").length - 1, 1);
    assert.equal(spawned?.env.PA_PROVIDER, "openai-codex"); assert.equal(spawned?.env.PA_MODEL, "gpt-6.2-sol");
    assert.equal(spawned?.env.PA_MODE, "direct"); assert.equal(spawned?.executionPlan?.skills.length, 1);
    assert.match(spawned!.executionPlan!.skills[0]!.path, /rogue-one-config\/skills\/global\/rogue-fixture\/SKILL.md$/);
    assert.equal(warnings.filter(line => line.includes("session_kind: general")).length, 1);
    const started = getDeploymentEvents(result.deploymentId!)[0];
    assert.equal(started?.rogue_one, true);
    assert.equal(started?.invocation_channel, "cli");
    assert.deepEqual(started?.agents, ["selected-agent"]); assert.match(started?.note ?? "", /^pa-rogue-one-config\/v1:/);
  });
});

test("PAP-412 PPA dry-run prints one compatibility notice for old PAPC and none after declaration", async () => {
  await withPiEnv(async root => {
    writeRogueOneTeamConfig(root);
    const teamPath = join(root, "teams/rogue-one.yaml");
    const diagnostics: string[] = [];
    const hooks = createPiHooks(stubAdapter({ onSpawn: () => assert.fail("dry-run must not spawn") }));
    const invoke = () => runCoreCommand(["deploy", "rogue-one", "--dry-run", "--repo", "pa-platform"], {
      binaryName: "ppa", hooks, io: { stdout: () => {}, stderr: line => diagnostics.push(line) },
    });
    const assertNoticeCount = (expected: number) => assert.equal(diagnostics.join("\n").split("\n").filter(line => line.includes("session_kind: general")).length, expected);
    assert.equal(await invoke(), 0, diagnostics.join("\n"));
    assertNoticeCount(1);
    diagnostics.length = 0;
    writeFileSync(teamPath, readFileSync(teamPath, "utf8").replaceAll("    mode_type: interactive", "    mode_type: interactive\n    session_kind: general"));
    assert.equal(await invoke(), 0, diagnostics.join("\n"));
    assertNoticeCount(0);
    assert.deepEqual(queryDeploymentStatuses(), []);
  });
});

test("PAP-412 a declared helper dry-run and retained resume use the general session path", async () => {
  await withPiEnv(async root => {
    writeRogueOneTeamConfig(root);
    const file = join(root, "teams/helper.yaml");
    writeFileSync(file, readFileSync(join(root, "teams/rogue-one.yaml"), "utf8")
      .replace("name: rogue-one", "name: helper")
      .replace("    mode_type: interactive", "    mode_type: interactive\n    session_kind: general\n    requires: [RC-HEADLESS]"));
    const warnings: string[] = [];
    let first: SpawnOpts | undefined, continued: SpawnOpts | undefined;
    const adapter = stubAdapter({ onSpawn: opts => { first = opts; }, onResume: opts => { continued = opts; } });
    const hooks = createPiHooks(adapter);
    const stdout: string[] = [];
    const io = { stdout: (line: string) => stdout.push(line), stderr: (line: string) => warnings.push(line) };
    const cli = (args: string[]) => runCoreCommand(["deploy", "helper", ...args], { binaryName: "ppa", hooks, io });
    const request = { team: "helper", repo: "pa-platform" };
    const dry = await cli(["--dry-run", "--repo", "pa-platform"]);
    assert.equal(dry, 0, warnings.join("\n"));
    const preview = /Deployment pending: (d-[a-f0-9]{6})/.exec(stdout.join("\n"))?.[1] ?? stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(preview);
    assert.match(readFileSync(join(getDeployPaths(preview).deployDir, "primer.md"), "utf8"), /Team: helper[\s\S]+## Evidence Routes[\s\S]+GENERAL SESSION ACTIVE/);
    assert.equal(warnings.some(line => line.includes("compatibility mode")), false);
    const fresh = await deployWithPi(request, adapter);
    assert.equal(fresh.status, "success", fresh.reason);
    assert.equal(first?.executionPlan?.rogue_one, true);
    assert.equal(first?.env.PA_ROGUE_ONE, "1");
    rmSync(file);
    const resumed = await cli(["--resume", fresh.deploymentId!, "--repo", "pa-platform"]);
    assert.equal(resumed, 0, warnings.join("\n"));
    assert.equal(continued?.executionPlan?.rogue_one, true);
    assert.match(readFileSync(continued!.primerPath, "utf8"), /Rogue shared guide fixture/);
  });
});

test("PAP-412 a managed start cannot acquire general admission on resume", async () => {
  await withPiEnv(async root => {
    const file = join(root, "teams/helper.yaml");
    const managed = "name: helper\nobjective: Fixture\nagents: []\ndefault_mode: direct\ndeploy_modes:\n  - id: direct\n    mode_type: interactive\n";
    writeFileSync(file, managed);
    const adapter = stubAdapter({});
    const initial = await deployWithPi({ team: "helper", repo: "pa-platform" }, adapter);
    assert.equal(initial.status, "success", initial.reason);
    const before = readdirSync(join(root, "deployments"));
    writeFileSync(file, `${managed}    session_kind: general\n`);
    const stopped = await deployWithPi({ team: "helper", repo: "pa-platform", resume: initial.deploymentId }, stubAdapter({ onResume: () => assert.fail("unexpected resume") }));
    assert.equal(stopped.status, "failed");
    assert.match(stopped.reason ?? "", /deployment mode selection rejected/);
    assert.deepEqual(readdirSync(join(root, "deployments")), before);
  });
});

test("PAP-349 rogue-one selection is configuration-causal and complete CLI pair wins", async () => {
  await withPiEnv(async (root) => {
    writeRogueOneTeamConfig(root); const seen: SpawnOpts[] = [];
    const adapter = stubAdapter({ onSpawn: opts => { seen.push(opts); } });
    assert.equal((await deployWithPi({ team: "rogue-one", repo: "pa-platform" }, adapter)).status, "success");
    assert.equal(seen.at(-1)?.env.PA_MODEL, "gpt-6.2-sol");
    assert.equal((await deployWithPi({ team: "rogue-one", mode: "alternative", repo: "pa-platform" }, adapter)).status, "success");
    assert.equal(seen.at(-1)?.env.PA_MODE, "alternative"); assert.equal(seen.at(-1)?.env.PA_MODEL, "gpt-6.1-sol");
    const file = join(root, "teams/rogue-one.yaml"); writeFileSync(file, readFileSync(file, "utf8").replace("default_mode: direct", "default_mode: alternative"));
    assert.equal((await deployWithPi({ team: "rogue-one", repo: "pa-platform" }, adapter)).status, "success");
    assert.equal(seen.at(-1)?.env.PA_MODE, "alternative");
    assert.equal((await deployWithPi({ team: "rogue-one", repo: "pa-platform", provider: "openai", model: "openai/gpt-6.2-sol" }, adapter)).status, "success");
    assert.equal(seen.at(-1)?.env.PA_MODEL, "gpt-6.2-sol");
    const activity = readFileSync(join(root, "deployments", seen.at(-1)!.deployId, "activity.jsonl"), "utf8"); assert.match(activity, /"resolution":"cli"/);
  });
});

test("PAP-349 rogue-one CLI resume uses all original resources after live team/guide/skill deletion", async () => {
  await withPiEnv(async (root, gitState) => {
    writeRogueOneTeamConfig(root); let fresh: SpawnOpts | undefined, resumed: SpawnOpts | undefined;
    const adapter = stubAdapter({ onSpawn: opts => { fresh = opts; }, onResume: opts => { resumed = opts; } });
    const initial = await deployWithPi({ team: "rogue-one", repo: "pa-platform", objective: "Original user work", timeout: 60 }, adapter);
    assert.equal(initial.status, "success", initial.reason); assert.ok(fresh);
    for (const directory of ["teams", "docs", "skills"]) rmSync(join(root, directory), { recursive: true });
    const errors: string[] = [];
    const code = await runCoreCommand(["deploy", "rogue-one", "--resume", initial.deploymentId!, "--repo", "pa-platform"], { binaryName: "ppa", hooks: createPiHooks(adapter), io: { stdout: () => {}, stderr: value => errors.push(value) } });
    assert.equal(code, 0, errors.join("\n")); assert.ok(resumed);
    assert.equal(resumed.env.PA_MODEL, "gpt-6.2-sol"); assert.equal(resumed.env.PA_MODE, "direct");
    assert.equal(resumed.executionPlan?.timeoutSeconds, 60);
    const primer = readFileSync(resumed.primerPath, "utf8");
    for (const marker of ["Original user work", "configured objective fixture", "Rogue shared guide fixture", "Rogue selected agent fixture"]) assert.ok(primer.includes(marker), marker);
    assert.equal(readFileSync(join(resumed.executionPlan!.skills[0]!.path, "../support.md"), "utf8"), "Original skill support fixture");
    assert.equal(gitState.readCommands().some(args => args[0] === "status"), false);
  });
});

for (const original of ["valid", "legacy", "tampered", "identity-tampered"] as const) {
  test(`PAP-349 ${original} native Rogue-One cannot resume as a same-mode helper before config or effects`, async t => {
    await withPiEnv(async root => {
      writeRogueOneTeamConfig(root);
      let id: string;
      if (original === "legacy") {
        id = "d-349abc";
        mkdirSync(getDeployPaths(id).deployDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(getDeployPaths(id).deployDir, "session-id-pi.txt"), "legacy-fixture-session", { mode: 0o600 });
        appendRegistryEvent({ deployment_id: id, team: "rogue-one", mode: "direct", rogue_one: true, runtime: "pi", event: "started", timestamp: new Date().toISOString() });
      } else {
        const initial = await deployWithPi({ team: "rogue-one", repo: "pa-platform" }, stubAdapter({}));
        assert.equal(initial.status, "success", initial.reason); assert.ok(initial.deploymentId);
        id = initial.deploymentId;
        const archive = join(getDeployPaths(id).deployDir, "rogue-one-config.json");
        if (original === "tampered") {
          chmodSync(archive, 0o600); writeFileSync(archive, `${readFileSync(archive, "utf8")} `); chmodSync(archive, 0o400);
        } else if (original === "identity-tampered") {
          getDb().prepare("UPDATE deployments SET team = ? WHERE deployment_id = ?").run("helper", id);
        }
      }
      const blocked = original === "identity-tampered" ? /REPOSITORY_ISOLATION_UNAVAILABLE/ : /continuation request conflicts/;
      for (const modeType of ["work", "interactive"] as const) {
        writeFileSync(join(root, "teams/helper.yaml"), `name: helper\ndescription: fixture\nobjective: Help\nagents: []\ndefault_mode: direct\ndeploy_modes:\n  - id: direct\n    label: Direct\n    mode_type: ${modeType}\n`);
        const effects: string[] = [];
        const adapter = stubAdapter({ preflight: async () => { effects.push("preflight"); }, onInstall: () => effects.push("hooks"), onDescribe: () => effects.push("tools"),
          onSpawn: () => effects.push("spawn"), onResume: () => effects.push("resume") });
        adapter.allocateSessionId = () => { effects.push("session-allocation"); return "forbidden"; };
        const dependencies: PiDeployDependencies = { observeOperation: operation => effects.push(operation) };
        const start = getDeploymentEvents(id); closeDb();
        const registry = readFileSync(join(root, "registry.db")), deployments = readdirSync(join(root, "deployments"));
        const archive = join(getDeployPaths(id).deployDir, "rogue-one-config.json");
        const retainedBytes = existsSync(archive) ? readFileSync(archive) : undefined;
        let configReads = 0;
        const originalRead = fs.readFileSync;
        const read = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
          if (String(args[0]).startsWith(join(root, "teams") + "/")) configReads++;
          return originalRead(...args);
        });
        syncBuiltinESMExports();
        try {
          const request = { team: "helper", mode: "direct", repo: "pa-platform", resume: id };
          const result = await deployWithPi(request, adapter, undefined, dependencies);
          assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
          assert.match(result.reason ?? "", blocked);
          const preflight = await createPiHooks(adapter, dependencies).deployPreflight?.(request);
          assert.match(preflight?.reason ?? "", blocked);
          assert.equal(configReads, 0, "no current-team or retained workflow config fallback");
        } finally { read.mock.restore(); syncBuiltinESMExports(); }
        // The CLI also uses retained identity before live configuration.
        const errors: string[] = [];
        const code = await runCoreCommand(["deploy", "helper", "--mode", "direct", "--resume", id, "--repo", "pa-platform"], {
          binaryName: "ppa", hooks: createPiHooks(adapter, dependencies), io: { stdout: () => {}, stderr: value => errors.push(value) },
        });
        assert.equal(code, 1); assert.match(errors.join("\n"), blocked);
        assert.deepEqual(effects, []);
        closeDb();
        assert.deepEqual(readFileSync(join(root, "registry.db")), registry);
        assert.deepEqual(readdirSync(join(root, "deployments")), deployments);
        assert.deepEqual(getDeploymentEvents(id), start);
        if (retainedBytes) assert.deepEqual(readFileSync(archive), retainedBytes);
      }
    });
  });
}

test("PAP-349 non-Rogue originals cannot be relabelled Rogue-One and protected isolation retains priority", async () => {
  for (const team of ["helper", "analyst"] as const) await withPiEnv(async root => {
    const id = "d-349abc";
    mkdirSync(getDeployPaths(id).deployDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(getDeployPaths(id).deployDir, "session-id-pi.txt"), "original-fixture-session", { mode: 0o600 });
    appendRegistryEvent({ deployment_id: id, team, mode: "direct", event: "started", timestamp: new Date().toISOString(), runtime: "pi" });
    let effects = 0;
    const adapter = stubAdapter({ preflight: async () => { effects++; }, onInstall: () => effects++, onDescribe: () => effects++, onSpawn: () => effects++, onResume: () => effects++ });
    const before = readdirSync(join(root, "deployments"));
    const result = await deployWithPi({ team: "rogue-one", repo: "missing-repository", resume: id, background: true }, adapter);
    assert.equal(result.status, "failed"); assert.equal(result.deploymentId, undefined);
    assert.match(result.reason ?? "", team === "analyst" ? /REPOSITORY_ISOLATION_UNAVAILABLE/ : /continuation request conflicts/);
    assert.equal(effects, 0); assert.deepEqual(readdirSync(join(root, "deployments")), before);
  });
});

test("PAP-349 rogue-one rejects bad selection, pair, authority and unsupported consumers before runtime spawn", async () => {
  await withPiEnv(async root => {
    writeRogueOneTeamConfig(root); let effects = 0;
    const adapter = stubAdapter({ onSpawn: () => { effects++; }, onResume: () => { effects++; } });
    for (const patch of [{ mode: "unknown" }, { provider: "openai" }, { provider: "unsupported", model: "other" }, { provider: "openai", model: "other/model" }, { background: true }, { invocationChannel: "agent-api" as const }]) {
      const result = await deployWithPi({ team: "rogue-one", repo: "pa-platform", ...patch }, adapter); assert.equal(result.status, "failed", JSON.stringify(patch));
    }
    const file = join(root, "teams/rogue-one.yaml");
    writeFileSync(join(root, "teams/near-match.yaml"), readFileSync(file, "utf8"));
    assert.equal((await deployWithPi({ team: "near-match", repo: "pa-platform" }, adapter)).status, "failed");
    writeFileSync(file, readFileSync(file, "utf8").replace("require_ticket: false", "require_ticket: true"));
    assert.equal((await deployWithPi({ team: "rogue-one", repo: "pa-platform" }, adapter)).status, "failed");
    assert.equal(effects, 0);
  });
});

test("PAP-349 rogue-one preflight source drift rejects without spawning or replacing captured bytes", async () => {
  await withPiEnv(async root => {
    writeRogueOneTeamConfig(root); let spawns = 0;
    const adapter = stubAdapter({ preflight: async () => { writeFileSync(join(root, "docs/shared.md"), "Changed during preflight"); }, onSpawn: () => { spawns++; } });
    const result = await deployWithPi({ team: "rogue-one", repo: "pa-platform" }, adapter);
    assert.equal(result.status, "failed"); assert.equal(spawns, 0);
    assert.match(result.reason ?? "", /changed during capture/);
  });
});

test("foreground PPA /quit emits one terminal event with no Git state operation", async () => {
  await withPiEnv(async (_root, gitState) => {
    let running = true;
    const input = new ForegroundDeploymentInput();
    const output = { write() { return true; } };
    let pty: ForegroundDeploymentPty;
    pty = new ForegroundDeploymentPty(() => {
      running = false;
      queueMicrotask(() => pty.emitExit(0));
    });
    const adapter = new PiAdapter({ cwd: tmpdir(), versionProbe: () => "0.84.4", nativeRegistryProbe: () => undefined, supervision: {
      spawnPty: () => pty as never, input: input as never, output: output as never,
      processExists: () => running,
    } });
    const deploymentPromise = deployWithPi({ team: "builder", mode: "implement" }, adapter);
    await nextTick();
    input.emit("data", "/quit\n");
    const result = await deploymentPromise;
    assert.equal(result.status, "success", result.reason);
    assert.deepEqual(pty.writes, ["/quit\n"]);
    assert.equal(input.isRaw, false);
    const terminalEvents = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminalEvents.length, 1);
    assert.equal(terminalEvents[0]?.event, "completed");
    assert.equal(terminalEvents[0]?.status, "partial");
    assert.match(terminalEvents[0]?.summary ?? "", /without a staged completion payload/);
    assert.equal(queryDeploymentStatus(result.deploymentId!)?.status, "partial");
    assert.deepEqual(gitState.readOperations(), []);
  });
});

test("ticketed rogue-one foreground keeps runtime outcome separate from terminal publication and local closeout", async () => {
  for (const scenario of ["partial", "failed", "registry", "local-closeout"] as const) {
    await withPiEnv(async root => {
      writeRogueOneTeamConfig(root);
      let id = "";
      const adapter = stubAdapter({
        onSpawn(opts) {
          id = opts.deployId;
          opts.onPid?.(process.pid);
          if (scenario === "registry") {
            // Abort the actual registry transaction, including any fallback
            // insert. The diagnostic must not claim a crash or leak DB prose.
            getDb().exec(`CREATE TRIGGER fixture_terminal_failure BEFORE INSERT ON registry_events
              WHEN NEW.event IN ('completed', 'crashed') BEGIN SELECT RAISE(ABORT, 'private fixture'); END`);
          }
          if (scenario === "local-closeout") mkdirSync(piTerminalStatusPath(getDeployPaths(id).deployDir));
        },
        result: sessionId => ({ sessionId, exitCode: scenario === "failed" ? 7 : 0, metadata: { sessionId } }),
      });
      const result = await deployWithPi({ team: "rogue-one", repo: "pa-platform", ticket: "PAP-391" }, adapter);
      assert.equal(result.deploymentId, id, result.reason);
      const events = getDeploymentEvents(id), terminal = events.filter(event => event.event === "completed" || event.event === "crashed");
      assert.equal(events.filter(event => event.event === "pid").length, 1);
      if (scenario === "registry") {
        assert.equal(result.status, "failed");
        assert.match(result.reason!, /^Pi terminal registry outcome could not be confirmed/);
        assert.doesNotMatch(result.reason!, /private fixture/);
        assert.deepEqual(terminal, []);
        assert.equal(queryDeploymentStatus(id)?.status, "running");
      } else {
        const status = scenario === "failed" ? "failed" : "partial";
        assert.equal(terminal.length, 1);
        assert.equal(terminal[0]?.event, "completed");
        assert.equal(terminal[0]?.status, status);
        assert.equal(terminal[0]?.exit_code, scenario === "failed" ? 7 : 0);
        assert.equal(queryDeploymentStatus(id)?.status, status);
        if (scenario === "local-closeout") {
          assert.equal(result.status, "failed");
          assert.match(result.reason!, /^Pi terminal registry outcome is recorded; local closeout did not finish/);
          assert.match(terminal[0]?.summary ?? "", /without a staged completion payload/);
        }
      }
    });
  }
});

test("foreground open-stdin output shapes exit naturally within 1000ms after child-exit evidence", { timeout: 15_000 }, async (context) => {
  type OutputShape = "valid-json" | "non-json" | "different-json";
  interface FixtureEvent {
    type: "child-exit-evidence" | "adapter-settled";
    outputShape: OutputShape;
    readableFlowing: boolean | null;
    dataListeners: number;
    readableFlowingBefore?: boolean | null;
    exitCode?: number;
  }
  const fixture = fileURLToPath(new URL("fixtures/foreground-open-stdin-child.ts", import.meta.url));
  const expectedOutput: Record<OutputShape, RegExp> = {
    "valid-json": /valid Pi output/,
    "non-json": /plain Pi terminal output/,
    "different-json": /"unexpected":\{"nested":"Pi output"\}/,
  };
  const runShape = async (outputShape: OutputShape): Promise<void> => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fixture, outputShape], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let carry = "";
    let evidenceAt = 0;
    let writerOpenAtEvidence = false;
    const events: FixtureEvent[] = [];
    let resolveEvidence!: (event: FixtureEvent) => void;
    const evidencePromise = new Promise<FixtureEvent>((resolve) => { resolveEvidence = resolve; });
    const observeLine = (line: string): void => {
      if (!line) return;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return; }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const event = parsed as Partial<FixtureEvent>;
      if (event.type !== "child-exit-evidence" && event.type !== "adapter-settled") return;
      events.push(event as FixtureEvent);
      if (event.type === "child-exit-evidence" && evidenceAt === 0) {
        evidenceAt = performance.now();
        writerOpenAtEvidence = child.stdin !== null && !child.stdin.writableEnded && !child.stdin.destroyed;
        resolveEvidence(event);
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      const lines = (carry + text).split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) observeLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal, at: performance.now() }));
    });
    const closePromise = new Promise<void>((resolve) => { child.once("close", () => resolve()); });

    try {
      const evidence = await within(evidencePromise, 10_000, `fixture did not report child-exit evidence; stderr=${stderr}`);
      assert.equal(evidence.outputShape, outputShape);
      assert.equal(evidence.readableFlowingBefore, null);
      assert.equal(evidence.readableFlowing, true);
      assert.equal(evidence.dataListeners, 1);
      assert.equal(writerOpenAtEvidence, true, "parent closed the subprocess stdin writer before exit measurement");

      const exited = await within(exitPromise, 1_000, () => `subprocess remained alive with open stdin; stdout=${stdout}; stderr=${stderr}`);
      await within(closePromise, 1_000, `subprocess stdio did not close; stdout=${stdout}; stderr=${stderr}`);
      if (carry) { observeLine(carry); carry = ""; }
      assert.equal(exited.code, 0, stderr);
      assert.equal(exited.signal, null);
      assert.match(stdout, expectedOutput[outputShape]);
      const exitElapsedMs = exited.at - evidenceAt;
      assert.ok(exitElapsedMs < 1_000, `subprocess exit took ${exitElapsedMs}ms after child-exit evidence`);
      const settlements = events.filter((event) => event.type === "adapter-settled");
      assert.equal(settlements.length, 1, stdout);
      assert.equal(settlements[0]?.outputShape, outputShape);
      assert.equal(settlements[0]?.exitCode, 0);
      assert.equal(settlements[0]?.readableFlowing, false);
      assert.equal(settlements[0]?.dataListeners, 0);
      assert.equal(child.stdin?.writableEnded, false, "test must not end the child stdin writer to induce exit");
      context.diagnostic(`open-stdin lifecycle (${outputShape}): before=${String(evidence.readableFlowingBefore)}, attached=${String(evidence.readableFlowing)}/${evidence.dataListeners} listener, settled=${String(settlements[0]?.readableFlowing)}/${settlements[0]?.dataListeners} listeners, writerOpen=${writerOpenAtEvidence}, naturalExitMs=${exitElapsedMs.toFixed(1)}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await within(closePromise, 1_000, "failed to clean up timed-out stdin fixture").catch(() => {});
      }
      child.stdin?.destroy();
    }
  };
  for (const outputShape of ["valid-json", "non-json", "different-json"] as const) await runShape(outputShape);
});

test("live foreground PTY PID protects status, wait, health, and sweep before settlement", async () => {
  await withPiEnv(async () => {
    let running = true;
    const input = new ForegroundDeploymentInput();
    const output = { write() { return true; } };
    const pty = new ForegroundDeploymentPty(() => {}, process.pid);
    const adapter = new PiAdapter({ cwd: tmpdir(), versionProbe: () => "0.84.4", nativeRegistryProbe: () => undefined, supervision: {
      spawnPty: () => pty as never, input: input as never, output: output as never,
      processExists: () => running,
    } });
    const deploymentPromise = deployWithPi({ team: "builder", mode: "implement" }, adapter);
    await nextTick();

    const live = queryDeploymentStatuses()[0];
    assert.ok(live);
    assert.equal(live.status, "running");
    assert.equal(live.pid, pty.pid);
    assert.deepEqual(getDeploymentEvents(live.deploy_id).map((event) => event.event), ["started", "pid"]);
    writePiTerminalStatus(getDeployPaths(live.deploy_id).deployDir, { type: "agent_end", stopReason: "stop", timestamp: new Date().toISOString() });

    const statusOutput: string[] = [];
    assert.equal(await runCoreCommand(["status", live.deploy_id], { io: { stdout: (line) => statusOutput.push(line), stderr: () => {} } }), 0);
    assert.match(statusOutput.join("\n"), /running/);
    assert.equal(await runCoreCommand(["health", "deployments", "--json"], { io: { stdout: () => {}, stderr: () => {} } }), 0);
    assert.equal(await runCoreCommand(["registry", "sweep", "--fix"], { io: { stdout: () => {}, stderr: () => {} } }), 0);
    assert.equal(queryDeploymentStatus(live.deploy_id)?.status, "running");
    assert.equal(getDeploymentEvents(live.deploy_id).filter((event) => event.event === "completed" || event.event === "crashed").length, 0);

    let sleeps = 0;
    const waitOutput: string[] = [];
    const waitCode = await runCoreCommand(["status", live.deploy_id, "--wait"], {
      io: { stdout: (line) => waitOutput.push(line), stderr: () => {} },
      processAlive: (pid) => pid === pty.pid && running,
      clock: () => sleeps * 250,
      sleep: async () => {
        sleeps += 1;
        running = false;
        pty.emitExit(0);
        await deploymentPromise;
      },
    });
    assert.equal(waitCode, 0);
    assert.equal(sleeps, 1);
    assert.match(waitOutput.join("\n"), /partial - ppa foreground session exited without a staged completion payload/);
    assert.equal(getDeploymentEvents(live.deploy_id).filter((event) => event.event === "pid").length, 1);
    assert.equal(getDeploymentEvents(live.deploy_id).filter((event) => event.event === "completed" || event.event === "crashed").length, 1);
    assert.equal(input.isRaw, false);
  });
});

test("foreground and background Pi children receive execution modes and exact plan repository keys", async () => {
  await withPiEnv(async () => {
    const captured: SpawnOpts[] = [];
    const adapter = stubAdapter({ onSpawn: (opts) => { captured.push(opts); } });
    assert.equal((await deployWithPi({ team: "builder", mode: "implement" }, adapter)).status, "success");
    assert.equal((await deployWithPi({ team: "builder", mode: "implement", background: true }, adapter)).status, "success");
    assert.equal(captured[0]?.env?.["PA_PI_EXECUTION_MODE"], "foreground");
    assert.equal(captured[1]?.env?.["PA_PI_EXECUTION_MODE"], "background");
    assert.equal(captured[0]?.executionPlan?.repoKey, "pa-platform");
    assert.equal(captured[1]?.executionPlan?.repoKey, "pa-platform");
    assert.equal(captured[0]?.env?.["PA_REPO_KEY"], captured[0]?.executionPlan?.repoKey);
    assert.equal(captured[1]?.env?.["PA_REPO_KEY"], captured[1]?.executionPlan?.repoKey);
  });
});

test("Pi orchestrator keeps its private lease capability in the trusted launcher closure for both launch modes", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    for (const background of [false, true]) {
      let protectedCapability = "";
      let deploymentId = "";
      const result = await deployWithPi({ team: "builder", mode: "orchestrator", ticket: "PAP-191", background }, stubAdapter({
        onSpawn: (opts) => {
          deploymentId = opts.deployId;
          const lease = inspectRepositoryMutationLease(repo).lease;
          protectedCapability = lease?.ownershipToken ?? "";
          assert.ok(protectedCapability);
          assert.equal(opts.env?.[PI_PARENT_LEASE_CAPABILITY_ENV], undefined);
          assert.equal(Object.hasOwn(opts.executionPlan?.environment ?? {}, PI_PARENT_LEASE_CAPABILITY_ENV), false);
          assert.doesNotMatch(readFileSync(opts.primerPath, "utf8"), new RegExp(escapeRegExp(protectedCapability)));
        },
      }));
      assert.equal(result.status, "success", result.reason);
      assert.ok(deploymentId);
      assert.doesNotMatch(JSON.stringify(getDeploymentEvents(deploymentId)), new RegExp(escapeRegExp(protectedCapability)));
      for (const name of readdirSync(getDeployPaths(deploymentId).deployDir)) {
        const path = join(getDeployPaths(deploymentId).deployDir, name);
        if (!statSync(path).isFile()) continue;
        assert.doesNotMatch(readFileSync(path, "utf8"), new RegExp(escapeRegExp(protectedCapability)), `${name} retained the parent capability`);
      }
      assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
    }
  });
});

test("authenticated inherited background implement admission advances parent authority and scrubs every child sink", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["checkout", "-b", "feature/PAP-191-inherited-test"], repo);
    for (const parentLaunchMode of ["foreground", "background"] as const) {
      const inheritedBudget = parentLaunchMode === "foreground" ? "86400" : "9007199254740991";
      process.env.PA_MAX_RUNTIME = inheritedBudget;
      const parentDeploymentId = `d-parent-${parentLaunchMode}`;
      const parentDir = join(root, "deployments", parentDeploymentId);
      mkdirSync(parentDir, { recursive: true });
      const acquired = acquireRepositoryMutationLease({
        canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId: parentDeploymentId,
        deploymentDirectory: parentDir, runtime: "pi", team: "builder", mode: "orchestrator",
        launchMode: parentLaunchMode, ticket: "PAP-191",
      });
      assert.equal(acquired.status, "acquired");
      if (acquired.status !== "acquired") continue;
      markParentRunning(parentDeploymentId);
      const capability = acquired.lease.ownershipToken;
      const leasePath = repositoryMutationLeasePath(repo);
      const parentBytes = readFileSync(leasePath);
      await withInheritedEnvironment({
        [PI_PARENT_LEASE_CAPABILITY_ENV]: capability,
        PA_DEPLOYMENT_ID: parentDeploymentId,
        PA_DEPLOYMENT_DIR: parentDir,
        PA_TEAM: "builder",
        PA_MODE: "orchestrator",
        PA_REPO: repo,
        PA_TICKET_ID: "PAP-191",
      }, async () => {
        let captured: SpawnOpts | undefined;
        let spawns = 0;
        const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true }, stubAdapter({
          onSpawn: (opts) => {
            captured = opts;
            spawns += 1;
            const borrower = inspectRepositoryMutationBorrower(repo);
            assert.equal(borrower.state, "live");
            assert.equal(borrower.borrower?.parentDeploymentId, parentDeploymentId);
            assert.equal(borrower.borrower?.timeoutSeconds, 1800);
            assert.equal(statSync(repositoryMutationBorrowerPath(repo)).mode & 0o777, 0o600);
            assert.ok(statSync(repositoryMutationBorrowerPath(repo)).size <= 64 * 1024);
            assert.deepEqual(readFileSync(leasePath), parentBytes);
          },
        }));
        assert.equal(result.status, "success", result.reason);
        assert.equal(spawns, 1);
        assert.ok(captured?.repositoryBorrower?.borrowerToken);
        assertTimeoutMetadata(captured!, Number(inheritedBudget));
        assert.equal(process.env.PA_MAX_RUNTIME, inheritedBudget);
        assert.equal(captured?.repositoryBorrower?.parentDeploymentId, parentDeploymentId);
        assert.equal(captured?.repositoryLease, undefined);
        assert.equal(captured?.env?.[PI_PARENT_LEASE_CAPABILITY_ENV], undefined);
        assert.doesNotMatch(readFileSync(captured!.primerPath, "utf8"), new RegExp(escapeRegExp(capability)));
        assert.doesNotMatch(JSON.stringify(getDeploymentEvents(result.deploymentId!)), new RegExp(escapeRegExp(capability)));
        assert.doesNotMatch(JSON.stringify(readActivityEvents(getDeployPaths(result.deploymentId!).activityLogPath)), new RegExp(escapeRegExp(capability)));
        for (const name of readdirSync(getDeployPaths(result.deploymentId!).deployDir)) {
          const path = join(getDeployPaths(result.deploymentId!).deployDir, name);
          if (statSync(path).isFile()) assert.doesNotMatch(readFileSync(path, "utf8"), new RegExp(escapeRegExp(capability)), `${name} retained the parent capability`);
        }
        assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent");
        assert.notDeepEqual(readFileSync(leasePath), parentBytes);
        assert.equal(inspectRepositoryMutationLease(repo).lease?.authorityChildDeploymentId, result.deploymentId);
        assert.equal(repositoryGitSnapshotsEqual(inspectRepositoryMutationLease(repo).lease!.preLaunchGitSnapshot, acquired.lease.preLaunchGitSnapshot), true);
      });
      assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: capability }).status, "released");
    }
  });
});

test("one live orchestrator admits two sequential direct children at the first child's finalized head", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["checkout", "-b", "feature/PAP-220-sequential"], repo);
    const initial = captureRepositoryGitSnapshot(repo);
    const parentDeploymentId = "d-aabbcc";
    const parentDirectory = join(root, "deployments", parentDeploymentId);
    mkdirSync(parentDirectory, { recursive: true });
    const parent = acquireRepositoryMutationLease({
      canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId: parentDeploymentId,
      deploymentDirectory: parentDirectory, runtime: "pi", team: "builder", mode: "orchestrator",
      launchMode: "foreground", ticket: "PAP-220", gitSnapshot: initial,
    });
    assert.equal(parent.status, "acquired");
    if (parent.status !== "acquired") return;
    const correlation = {
      ticket_id: "PAP-220", repo, repo_root: repo, worktree_root: repo,
      treehouse_path: repo, treehouse_lease_id: "lease-sequential", treehouse_lease_holder: "pa:pa-platform:PAP-220",
      branch_state: "materialized" as const, ticket_slot_id: "pa:pa-platform:PAP-220", repository_permit: 1 as const,
    };
    appendRegistryEvent({
      deployment_id: parentDeploymentId, team: "builder", mode: "orchestrator", event: "started", timestamp: new Date().toISOString(),
      runtime: "pi", binary: "ppa", repository_slot: "orchestrator", builder_authority: "orchestrator",
      ...correlation, branch_head_sha: initial.head,
    });

    const startChild = (deploymentId: string, head: string): void => appendRegistryEvent({
      deployment_id: deploymentId, team: "builder", mode: "implement", event: "started", timestamp: new Date().toISOString(),
      runtime: "pi", binary: "ppa", repository_slot: "implement", parent_deployment_id: parentDeploymentId,
      builder_authority: "parented-implement", ...correlation, branch_head_sha: head,
    });
    const registerChild = (deploymentId: string, snapshot: ReturnType<typeof captureRepositoryGitSnapshot>) => registerRepositoryMutationBorrower({
      capability: parent.lease.ownershipToken, canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo,
      parentDeploymentId, deploymentId, deploymentDirectory: join(root, "deployments", deploymentId),
      runtime: "pi", team: "builder", mode: "implement", launchMode: "background", ticket: "PAP-220",
      branch: snapshot.branch, timeoutSeconds: 60, gitSnapshot: snapshot,
    });

    startChild("d-bbccdd", initial.head);
    const first = registerChild("d-bbccdd", initial);
    assert.equal(first.status, "registered");
    if (first.status !== "registered") return;
    git(["commit", "--allow-empty", "-m", "first direct child"], repo);
    const firstFinal = captureRepositoryGitSnapshot(repo);
    assert.equal(finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: repo, borrowerToken: first.borrower.borrowerToken, deploymentId: "d-bbccdd",
      finalGitSnapshot: firstFinal, dependencies: { publishParentAuthoritySnapshot: advanceParentAuthoritySnapshot },
    }).status, "finalized");

    assert.equal(queryDeploymentStatus(parentDeploymentId)?.branch_head_sha, firstFinal.head);
    assert.equal(getDeploymentEvents(parentDeploymentId).find((event) => event.event === "started")?.branch_head_sha, initial.head);
    assert.equal(inspectRepositoryMutationLease(repo).lease?.preLaunchGitSnapshot.head, initial.head);
    assert.equal(inspectRepositoryMutationLease(repo).lease?.authorityGitSnapshot?.head, firstFinal.head);

    startChild("d-ccddee", firstFinal.head);
    const second = registerChild("d-ccddee", firstFinal);
    assert.equal(second.status, "registered");
    if (second.status !== "registered") return;
    assert.equal(registerChild("d-ddeeff", firstFinal).status, "rejected", "the second child admits exactly once");
    assert.equal(finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: repo, borrowerToken: second.borrower.borrowerToken, deploymentId: "d-ccddee",
      finalGitSnapshot: firstFinal, dependencies: { publishParentAuthoritySnapshot: advanceParentAuthoritySnapshot },
    }).status, "finalized");
    assert.equal(inspectRepositoryMutationLease(repo).lease?.authorityChildDeploymentId, "d-ccddee");
    assert.deepEqual(getDeploymentEvents(parentDeploymentId).filter((event) => event.event === "updated").map((event) => event.note), [
      "direct-child-authority:d-bbccdd", "direct-child-authority:d-ccddee",
    ]);
    assert.equal(queryDeploymentStatus(parentDeploymentId)?.status, "running", "the orchestrator remains live without restart");
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: parent.lease.ownershipToken }).status, "released");
  });
});

test("matching ticket branches preserve ordinary admission and advance parent authority", async () => {
  for (const kind of ["primary", "linked"] as const) {
    await withPiEnv(async (root) => {
      const primary = join(root, "repo");
      let worktree = primary;
      if (kind === "linked") {
        worktree = join(root, "matching-linked");
        execFileSync(REAL_GIT, ["worktree", "add", "-b", "feature/PAP-198-matching-linked", worktree], { cwd: primary, stdio: "ignore" });
      } else {
        git(["checkout", "-b", "feature/PAP-198-matching-primary"], primary);
      }
      process.chdir(worktree);
      const parent = await startHeldOrchestrator();
      const parentPath = repositoryMutationLeasePath(worktree);
      const before = readFileSync(parentPath);
      await withInheritedEnvironment({
        PA_DEPLOYMENT_ID: parent.opts.deployId,
        PA_DEPLOYMENT_DIR: getDeployPaths(parent.opts.deployId).deployDir,
        PA_TEAM: "builder", PA_MODE: "orchestrator", PA_REPO: primary, PA_TICKET_ID: "PAP-198",
      }, async () => {
        let spawns = 0;
        const child = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-198", background: true, timeout: 60 }, stubAdapter({
          onSpawn: () => { spawns += 1; assert.deepEqual(readFileSync(parentPath), before); },
        }));
        assert.equal(child.status, "success", `${kind}: ${child.reason ?? ""}`);
        assert.equal(spawns, 1);
        assert.notDeepEqual(readFileSync(parentPath), before);
        assert.equal(inspectRepositoryMutationLease(worktree).lease?.authorityChildDeploymentId, child.deploymentId);
      });
      parent.release();
      assert.equal((await parent.result).status, "success");
    });
  }
});

test("new ticket branch transition reconciles at child admission", async () => {
  await withPiEnv(async (root, gitState) => {
    const repo = join(root, "repo");
    git(["update-ref", "refs/remotes/origin/develop", "HEAD"], repo);
    const parent = await startHeldOrchestrator();
    const parentPath = repositoryMutationLeasePath(repo);
    const before = readFileSync(parentPath);
    const operationOffset = gitState.readCommands().length;
    assert.equal(await runCoreCommand(["branch", "create", "PAP-198", "--topic", "created"]), 0);
    const current = captureRepositoryGitSnapshot(repo);
    await withInheritedEnvironment({
      PA_DEPLOYMENT_ID: parent.opts.deployId,
      PA_DEPLOYMENT_DIR: getDeployPaths(parent.opts.deployId).deployDir,
      PA_TEAM: "builder", PA_MODE: "orchestrator", PA_REPO: repo, PA_TICKET_ID: "PAP-198",
    }, async () => {
      let spawns = 0;
      const child = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-198", background: true, timeout: 60 }, stubAdapter({
        onSpawn: (opts) => {
          spawns += 1;
          const leaseSnapshot = inspectRepositoryMutationLease(repo).lease?.authorityGitSnapshot;
          const borrowerSnapshot = inspectRepositoryMutationBorrower(repo).borrower?.launchGitSnapshot;
          assert.equal(repositoryGitSnapshotsEqual(opts.executionPlan!.repositoryAdmission.gitSnapshot!, current), true);
          assert.equal(repositoryGitSnapshotsEqual(leaseSnapshot!, current), true);
          assert.equal(repositoryGitSnapshotsEqual(borrowerSnapshot!, current), true);
        },
      }));
      assert.equal(child.status, "success", child.reason);
      assert.equal(spawns, 1);
      assert.notDeepEqual(readFileSync(parentPath), before);
      assert.equal(inspectRepositoryMutationLease(repo).lease?.branchTransitioned, true);
      assert.equal(gitState.readCommands().slice(operationOffset).some((args) => args[0] === "fetch"), false);
    });
    parent.release();
    assert.equal((await parent.result).status, "success");
  });
});

test("existing ticket branch switch reconciles at child admission", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    const developHead = git(["rev-parse", "HEAD"], repo);
    git(["update-ref", "refs/remotes/origin/develop", developHead], repo);
    git(["checkout", "-b", "feature/PAP-198-existing"], repo);
    git(["commit", "--allow-empty", "-m", "existing branch head"], repo);
    const existingHead = git(["rev-parse", "HEAD"], repo);
    assert.notEqual(existingHead, developHead);
    git(["switch", "develop"], repo);
    const parent = await startHeldOrchestrator();
    git(["switch", "feature/PAP-198-existing"], repo);
    await withInheritedEnvironment({
      PA_DEPLOYMENT_ID: parent.opts.deployId,
      PA_DEPLOYMENT_DIR: getDeployPaths(parent.opts.deployId).deployDir,
      PA_TEAM: "builder", PA_MODE: "orchestrator", PA_REPO: repo, PA_TICKET_ID: "PAP-198",
    }, async () => {
      let observedHead = "";
      const child = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-198", background: true, timeout: 60 }, stubAdapter({
        onSpawn: (opts) => { observedHead = opts.executionPlan?.repositoryAdmission.gitSnapshot?.head ?? ""; },
      }));
      assert.equal(child.status, "success", child.reason);
      assert.equal(observedHead, existingHead);
      assert.equal(inspectRepositoryMutationLease(repo).lease?.authorityGitSnapshot?.head, existingHead);
    });
    parent.release();
    assert.equal((await parent.result).status, "success");
  });
});

test("ineligible Pi orchestrator branch transitions spawn no child", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    const parent = await startHeldOrchestrator();
    const parentPath = repositoryMutationLeasePath(repo);
    const before = readFileSync(parentPath);
    git(["checkout", "-b", "feature/PAP-198-missing-origin"], repo);
    await withInheritedEnvironment({
      PA_DEPLOYMENT_ID: parent.opts.deployId,
      PA_DEPLOYMENT_DIR: getDeployPaths(parent.opts.deployId).deployDir,
      PA_TEAM: "builder", PA_MODE: "orchestrator", PA_REPO: repo, PA_TICKET_ID: "PAP-198",
    }, async () => {
      let spawns = 0;
      const child = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-198", background: true, timeout: 60 }, stubAdapter({
        onSpawn: () => { spawns += 1; },
      }));
      assert.equal(child.status, "failed");
      assert.equal(spawns, 0);
      assert.match(child.reason ?? "", /immutable launch-time origin develop HEAD is absent/);
      assert.match(child.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.ok((child.reason ?? "").length <= 2_000);
      assert.deepEqual(readFileSync(parentPath), before);
      assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent");
    });
    parent.release();
    assert.equal((await parent.result).status, "success");
  });
});

test("transition contenders admit exactly one child", { timeout: 120_000 }, async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["update-ref", "refs/remotes/origin/develop", "HEAD"], repo);
    const parent = await startHeldOrchestrator();
    try {
      const protectedCapability = inspectRepositoryMutationLease(repo).lease!.ownershipToken;
      git(["checkout", "-b", "feature/PAP-198-contenders"], repo);
      const protectedDigest = captureRepositoryGitSnapshot(repo).digestSha256!;
      let protectedBorrowerToken = "";
      let releaseWinner!: () => void;
      const heldWinner = new Promise<SpawnResult>((resolveResult) => {
        releaseWinner = () => resolveResult({ sessionId: "authoritative-session-id", exitCode: 0, metadata: { sessionId: "authoritative-session-id" } });
      });
      let spawns = 0;
      let completed = 0;
      let waiting = true;
      await withInheritedEnvironment({
        PA_DEPLOYMENT_ID: parent.opts.deployId,
        PA_DEPLOYMENT_DIR: getDeployPaths(parent.opts.deployId).deployDir,
        PA_TEAM: "builder", PA_MODE: "orchestrator", PA_REPO: repo, PA_TICKET_ID: "PAP-198",
      }, async () => {
        const adapter = stubAdapter({ onSpawn: (opts) => { spawns += 1; protectedBorrowerToken = opts.repositoryBorrower?.borrowerToken ?? ""; }, result: () => heldWinner });
        const contenders = Array.from({ length: 50 }, () => deployWithPi(
          { team: "builder", mode: "implement", ticket: "PAP-198", background: true, timeout: 60 }, adapter,
        ).then((outcome) => { completed += 1; return outcome; }));
        try {
          await within((async () => { while (waiting && completed < 49) await nextTick(); })(), 90_000, () => `only ${completed} transition contenders completed`);
          assert.equal(spawns, 1);
          assert.equal(inspectRepositoryMutationBorrower(repo).state, "live");
          releaseWinner();
          const outcomes = await Promise.all(contenders);
          assert.equal(outcomes.filter((outcome) => outcome.status === "success").length, 1);
          const failures = outcomes.filter((outcome) => outcome.status === "failed");
          assert.equal(failures.length, 49);
          assert.equal(failures.every((outcome) => (outcome.reason ?? "").length <= 2_000), true);
          assert.equal(failures.every((outcome) => /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s.test(outcome.reason ?? "")), true);
          assert.ok(protectedBorrowerToken);
          for (const outcome of failures) {
            for (const protectedValue of [protectedCapability, protectedBorrowerToken, protectedDigest]) {
              assert.doesNotMatch(outcome.reason ?? "", new RegExp(escapeRegExp(protectedValue)));
            }
          }
        } finally {
          // A failed assertion/deadline must not retain synthetic live runtimes
          // or restore their environment while sibling admissions are pending.
          waiting = false;
          releaseWinner();
          await Promise.allSettled(contenders);
        }
      });
    } finally {
      parent.release();
      assert.equal((await parent.result).status, "success");
    }
  });
});

test("approved classified dirty direct child admits once, renders exact scope, and advances parent authority", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["checkout", "-b", "feature/PAP-191-dirty-direct"], repo);
    writeFileSync(join(repo, "README.md"), "# Preserved PAP-191 work\n");
    const parentDeploymentId = "d-parent-dirty";
    const parentDir = join(root, "deployments", parentDeploymentId);
    const acquired = acquireRepositoryMutationLease({
      canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId: parentDeploymentId,
      deploymentDirectory: parentDir, runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", ticket: "PAP-191",
    });
    assert.equal(acquired.status, "acquired");
    if (acquired.status !== "acquired") return;
    markParentRunning(parentDeploymentId);
    const inspection = inspectRepositoryMutationLease(repo);
    assert.ok(inspection.evidenceIdentity);
    const approval: RepositoryDirtyBorrowApproval = {
      schemaVersion: 1,
      receiptId: "receipt-private-sentinel",
      approvalReference: "approval-private-sentinel",
      approvedAt: new Date().toISOString(),
      action: "preserve-and-continue",
      parentDeploymentId,
      parentDeploymentDirectory: parentDir,
      parentProcessFingerprint: acquired.lease.processFingerprint,
      parentLeaseEvidenceIdentity: inspection.evidenceIdentity!,
      canonicalRepoKey: "pa-platform",
      canonicalRepoRoot: repo,
      ticket: "PAP-191",
      branch: acquired.lease.preLaunchGitSnapshot.branch,
      snapshot: acquired.lease.preLaunchGitSnapshot,
      classifications: [{ path: "README.md", classification: "active-ticket-preserved" }],
      plannedNewPaths: ["packages/new-approved.ts"],
    };
    const approvalPath = publishRepositoryDirtyBorrowApproval(approval);
    const capability = acquired.lease.ownershipToken;
    const parentBytes = readFileSync(repositoryMutationLeasePath(repo));
    await withInheritedEnvironment({
      [PI_PARENT_LEASE_CAPABILITY_ENV]: capability,
      PA_DEPLOYMENT_ID: parentDeploymentId,
      PA_DEPLOYMENT_DIR: parentDir,
      PA_TEAM: "builder",
      PA_MODE: "orchestrator",
      PA_REPO: repo,
      PA_TICKET_ID: "PAP-191",
    }, async () => {
      let spawns = 0;
      const contenderAdapter = stubAdapter({
        onSpawn: (opts) => {
          spawns += 1;
          const primer = readFileSync(opts.primerPath, "utf8");
          assert.match(primer, /Exact Approved Dirty Borrower Scope/);
          assert.match(primer, /- README\.md/);
          assert.match(primer, /- packages\/new-approved\.ts/);
          assert.doesNotMatch(primer, /receipt-private-sentinel|approval-private-sentinel|[0-9a-f]{64}/);
          assert.deepEqual(opts.executionPlan?.repositoryAdmission.approvedMutationPaths, ["README.md", "packages/new-approved.ts"]);
          assert.equal(opts.repositoryBorrower?.repositoryGitDir, opts.executionPlan?.repositoryGitDir);
          assert.equal(opts.repositoryBorrower?.repositoryGitCommonDir, opts.executionPlan?.repositoryGitCommonDir);
          assert.deepEqual(readFileSync(repositoryMutationLeasePath(repo)), parentBytes);
          mkdirSync(join(repo, "packages"), { recursive: true });
          writeFileSync(join(repo, "packages", "new-approved.ts"), "export {};\n");
        },
      });
      const contenders = await Promise.all(Array.from({ length: 50 }, () =>
        deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true, timeout: 60 }, contenderAdapter)));
      const admitted = contenders.find((result) => result.status === "success");
      assert.ok(admitted);
      assert.equal(contenders.filter((result) => result.status === "success").length, 1);
      assert.equal(contenders.filter((result) => result.status === "failed").length, 49);
      assert.equal(spawns, 1);
      assert.equal(existsSync(approvalPath), false);
      assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent");
      const advancedParentBytes = readFileSync(repositoryMutationLeasePath(repo));
      assert.notDeepEqual(advancedParentBytes, parentBytes);
      assert.deepEqual(inspectRepositoryMutationLease(repo).lease?.authorityGitSnapshot?.statusEntries?.map((entry) => entry.path), ["README.md", "packages/new-approved.ts"]);
      const sinks = [
        JSON.stringify(getDeploymentEvents(admitted.deploymentId!)),
        JSON.stringify(readActivityEvents(getDeployPaths(admitted.deploymentId!).activityLogPath)),
        ...readdirSync(getDeployPaths(admitted.deploymentId!).deployDir).filter((name) => statSync(join(getDeployPaths(admitted.deploymentId!).deployDir, name)).isFile()).map((name) => readFileSync(join(getDeployPaths(admitted.deploymentId!).deployDir, name), "utf8")),
      ].join("\n");
      for (const protectedValue of [capability, approval.receiptId, approval.approvalReference, approval.snapshot.digestSha256!]) assert.doesNotMatch(sinks, new RegExp(escapeRegExp(protectedValue)));

      let replaySpawns = 0;
      const replay = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true, timeout: 60 }, stubAdapter({ onSpawn: () => { replaySpawns += 1; } }));
      assert.equal(replay.status, "failed");
      assert.equal(replaySpawns, 0);
      assert.match(replay.reason ?? "", /dirty-approval/);
      assert.deepEqual(readFileSync(repositoryMutationLeasePath(repo)), advancedParentBytes);
    });
    assert.notDeepEqual(readFileSync(repositoryMutationLeasePath(repo)), parentBytes);
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: capability }).status, "released");
  });
});

test("inherited admission rejects parent-only, capability, context, mode, dirty-state, and rollback cases before spawn", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["checkout", "-b", "feature/PAP-191-rejection-test"], repo);
    const parentDeploymentId = "d-parent-rejections";
    const parentDir = join(root, "deployments", parentDeploymentId);
    mkdirSync(parentDir, { recursive: true });
    const acquired = acquireRepositoryMutationLease({
      canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId: parentDeploymentId,
      deploymentDirectory: parentDir, runtime: "pi", team: "builder", mode: "orchestrator", ticket: "PAP-191",
    });
    assert.equal(acquired.status, "acquired");
    if (acquired.status !== "acquired") return;
    markParentRunning(parentDeploymentId);
    const capability = acquired.lease.ownershipToken;
    const leasePath = repositoryMutationLeasePath(repo);
    const parentBytes = readFileSync(leasePath);
    await withInheritedEnvironment({ PA_DEPLOYMENT_ID: parentDeploymentId, PA_DEPLOYMENT_DIR: parentDir, PA_TEAM: "builder", PA_MODE: "orchestrator", PA_REPO: repo, PA_TICKET_ID: "PAP-191" }, async () => {
      const cases = [
        { name: "mismatched parent", capability, parentId: "d-unrelated-parent", request: { team: "builder", mode: "implement", ticket: "PAP-191", background: true } },
        { name: "foreground child", capability, request: { team: "builder", mode: "implement", ticket: "PAP-191" } },
        { name: "child mode", capability, request: { team: "builder", mode: "orchestrator", ticket: "PAP-191", background: true } },
      ] as const;
      for (const item of cases) {
        if (item.capability === undefined) delete process.env[PI_PARENT_LEASE_CAPABILITY_ENV];
        else process.env[PI_PARENT_LEASE_CAPABILITY_ENV] = item.capability;
        process.env["PA_DEPLOYMENT_ID"] = "parentId" in item ? item.parentId : parentDeploymentId;
        let spawns = 0;
        const result = await deployWithPi(item.request, stubAdapter({ onSpawn: () => { spawns += 1; } }));
        assert.equal(result.status, "failed", item.name);
        assert.equal(spawns, 0, item.name);
        assert.ok((result.reason ?? "").length <= 2_000, item.name);
        assert.match(result.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s, item.name);
        assert.doesNotMatch(result.reason ?? "", new RegExp(escapeRegExp(capability)), item.name);
        assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent", item.name);
        assert.deepEqual(readFileSync(leasePath), parentBytes, item.name);
      }

      process.env[PI_PARENT_LEASE_CAPABILITY_ENV] = capability;
      process.env["PA_DEPLOYMENT_ID"] = parentDeploymentId;
      // Requirements startup authenticates the ticket's registered repository,
      // even when it has no admitted workflow or project-command registration.
      writeFileSync(join(root, "tickets/PAP-191.json"), JSON.stringify({ id: "PAP-191", project: "pa-platform", title: "Requirements startup fixture" }));
      let requirementsSpawns = 0;
      const requirements = await deployWithPi(
        { team: "requirements", mode: "consult", ticket: "PAP-191", background: true },
        stubAdapter({ onSpawn: () => { requirementsSpawns += 1; } }),
      );
      assert.equal(requirements.status, "success", requirements.reason);
      assert.equal(requirementsSpawns, 1);
      assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent");
      assert.deepEqual(readFileSync(leasePath), parentBytes);

      const dirtyCases = [
        { name: "staged", prepare: () => { writeFileSync(join(repo, "staged.txt"), "staged\n"); git(["add", "staged.txt"], repo); }, clean: () => { git(["restore", "--staged", "staged.txt"], repo); rmSync(join(repo, "staged.txt")); } },
        { name: "unstaged", prepare: () => writeFileSync(join(repo, "README.md"), "# Changed\n"), clean: () => { git(["restore", "README.md"], repo); } },
        { name: "untracked", prepare: () => writeFileSync(join(repo, "untracked.txt"), "untracked\n"), clean: () => rmSync(join(repo, "untracked.txt")) },
      ];
      for (const dirty of dirtyCases) for (const force of [false, true]) {
        dirty.prepare();
        let spawns = 0;
        const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true, force }, stubAdapter({ onSpawn: () => { spawns += 1; } }));
        assert.equal(result.status, "failed", `${dirty.name} force=${force}`);
        assert.match(result.reason ?? "", /dirty-approval/);
        assert.match(result.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
        assert.equal(spawns, 0);
        assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent");
        assert.deepEqual(readFileSync(leasePath), parentBytes);
        dirty.clean();
      }

      let rollbackSpawns = 0;
      const rollback = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true }, stubAdapter({
        onSpawn: () => { rollbackSpawns += 1; throw new Error(`launch failed ${capability}`); },
      }));
      assert.equal(rollback.status, "failed");
      assert.equal(rollbackSpawns, 1);
      assert.match(rollback.reason ?? "", new RegExp(escapeRegExp(capability)));
      assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent");
      assert.deepEqual(readFileSync(leasePath), parentBytes);
    });
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: capability }).status, "released");
  });
});

test("failed readiness with an unverified live transferred runner retains blocking authority until verified death", { timeout: 15_000 }, async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["checkout", "-b", "feature/PAP-191-readiness-live"], repo);
    const parentDeploymentId = "d-parent-readiness-live";
    const parentDir = join(root, "deployments", parentDeploymentId);
    mkdirSync(parentDir, { recursive: true });
    const parent = acquireRepositoryMutationLease({
      canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId: parentDeploymentId,
      deploymentDirectory: parentDir, runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", ticket: "PAP-191",
    });
    assert.equal(parent.status, "acquired");
    if (parent.status !== "acquired") return;
    markParentRunning(parentDeploymentId);
    let runner: ReturnType<typeof spawn> | undefined;
    let borrowerToken = "";
    let childDeploymentId = "";
    let clock = 0;
    const adapter = new PiAdapter({
      cwd: repo,
      env: process.env,
      versionProbe: () => "0.84.4",
      nativeRegistryProbe: () => undefined,
      supervision: {
        launchBackgroundRunner: ((_runnerPath, configPath) => {
          const config = readPiBackgroundConfig(configPath);
          const handoff = readPiRepositoryHandoff(config.repositoryHandoffPath!);
          assert.ok(handoff.repositoryBorrower);
          borrowerToken = handoff.repositoryBorrower.borrowerToken;
          childDeploymentId = config.deploymentId;
          runner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
          assert.ok(runner.pid);
          const fingerprint = readProcessFingerprint(runner.pid!);
          assert.ok(fingerprint);
          const transfer = transferRepositoryMutationBorrower({
            canonicalRepoRoot: repo,
            borrowerToken,
            nextProcessFingerprint: fingerprint!,
          });
          assert.equal(transfer.status, "transferred");
          rmSync(config.repositoryHandoffPath!);
          return runner;
        }),
        readinessNow: () => clock,
        readinessSleep: async (milliseconds) => { clock += milliseconds; },
        readinessTimeoutMs: 50,
        sendSignal: () => { /* fixture deliberately remains live */ },
        processGroupGone: (pid) => {
          try { process.kill(-pid, 0); return false; }
          catch { return true; }
        },
      },
    });
    try {
      await withInheritedEnvironment({
        PA_DEPLOYMENT_ID: parentDeploymentId,
        PA_DEPLOYMENT_DIR: parentDir,
        PA_TEAM: "builder",
        PA_MODE: "orchestrator",
        PA_REPO: repo,
        PA_TICKET_ID: "PAP-191",
      }, async () => {
        const failed = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true, timeout: 60 }, adapter);
        assert.equal(failed.status, "failed");
        assert.match(failed.reason ?? "", /uncertain-live/);
        assert.match(failed.reason ?? "", /preserve the blocking borrower\/finalizing evidence.*verify the recorded sibling runner has terminated/s);
        assert.match(failed.reason ?? "", /finalize the matching borrower only after verified death.*do not dispatch a sibling or unrelated builder/s);
        assert.doesNotMatch(failed.reason ?? "", /zero-entry Git snapshot|for clean borrowing|ordinary clean retry/i);
        assert.equal(inspectRepositoryMutationBorrower(repo).state, "live");
        assert.equal((JSON.parse(readFileSync(repositoryMutationBorrowerPath(repo), "utf8")) as Record<string, unknown>)["finalizationState"], "finalizing");

        let siblingSpawns = 0;
        const sibling = await deployWithPi(
          { team: "builder", mode: "implement", ticket: "PAP-191", background: true, timeout: 60 },
          stubAdapter({ onSpawn: () => { siblingSpawns += 1; } }),
        );
        assert.equal(sibling.status, "failed");
        assert.equal(siblingSpawns, 0);
        assert.match(sibling.reason ?? "", /borrower-state/);
        assert.match(sibling.reason ?? "", /preserve the blocking borrower\/finalizing evidence.*verify the recorded sibling runner has terminated/s);
        assert.match(sibling.reason ?? "", /finalize the matching borrower only after verified death.*do not dispatch a sibling or unrelated builder/s);
        assert.doesNotMatch(sibling.reason ?? "", /zero-entry Git snapshot|for clean borrowing|ordinary clean retry/i);

        const unrelated = acquireRepositoryMutationLease({
          canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId: "d-unrelated",
          deploymentDirectory: join(root, "deployments", "d-unrelated"), runtime: "pi", team: "builder", mode: "implement", force: true,
        });
        assert.equal(unrelated.status, "rejected");
      });
    } finally {
      if (runner?.pid) {
        try { process.kill(-runner.pid, "SIGKILL"); } catch { /* already gone */ }
        await new Promise<void>((resolve) => runner!.once("close", () => resolve()));
      }
    }
    const finalized = finalizeRepositoryMutationBorrower({
      canonicalRepoRoot: repo, borrowerToken, deploymentId: childDeploymentId,
    });
    assert.equal(finalized.status, "invalid-evidence", "PID death is not retained terminal execution proof");
    assert.notEqual(inspectRepositoryMutationBorrower(repo).state, "absent");
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: parent.lease.ownershipToken }).status, "borrower-invalid");
  });
});

test("foreground and background orchestrator finalization waits for a live child before releasing parent ownership", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["checkout", "-b", "feature/PAP-191-parent-wait"], repo);
    for (const background of [false, true]) {
      let childFinalization: Promise<void> | undefined;
      const result = await deployWithPi({ team: "builder", mode: "orchestrator", ticket: "PAP-191", background, timeout: 60 }, stubAdapter({
        onSpawn: (opts) => {
          const lease = inspectRepositoryMutationLease(repo).lease;
          assert.ok(lease);
          const parentBytes = readFileSync(repositoryMutationLeasePath(repo));
          const childDeploymentId = `d-waiting-child-${background ? "background" : "foreground"}`;
          const registration = registerRepositoryMutationBorrower({
            capability: lease.ownershipToken,
            canonicalRepoKey: "pa-platform",
            canonicalRepoRoot: repo,
            parentDeploymentId: opts.deployId,
            deploymentId: childDeploymentId,
            deploymentDirectory: join(root, "deployments", childDeploymentId),
            runtime: "pi",
            team: "builder",
            mode: "implement",
            launchMode: "background",
            ticket: "PAP-191",
            branch: "feature/PAP-191-parent-wait",
            timeoutSeconds: 60,
          });
          assert.equal(registration.status, "registered");
          if (registration.status !== "registered") return;
          childFinalization = new Promise<void>((resolve) => setImmediate(() => {
            assert.deepEqual(readFileSync(repositoryMutationLeasePath(repo)), parentBytes);
            const finalized = finalizeRepositoryMutationBorrower({
              canonicalRepoRoot: repo,
              borrowerToken: registration.borrower.borrowerToken,
              deploymentId: childDeploymentId,
            });
            assert.equal(finalized.status, "finalized");
            if (finalized.status === "finalized") assert.equal(finalized.parentLease, "retained");
            resolve();
          }));
        },
      }));
      assert.equal(result.status, "success", result.reason);
      await childFinalization;
      assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent");
      assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
    }
  });
});

test("inherited success advances parent authority while failure, timeout, and cancellation preserve it", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["checkout", "-b", "feature/PAP-191-terminal-test"], repo);
    const parentDeploymentId = "d-parent-terminal";
    const acquired = acquireRepositoryMutationLease({
      canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId: parentDeploymentId,
      deploymentDirectory: join(root, "deployments", parentDeploymentId), runtime: "pi", team: "builder", mode: "orchestrator",
    });
    assert.equal(acquired.status, "acquired");
    if (acquired.status !== "acquired") return;
    markParentRunning(parentDeploymentId);
    const capability = acquired.lease.ownershipToken;
    const leasePath = repositoryMutationLeasePath(repo);
    const parentBytes = readFileSync(leasePath);
    let expectedParentBytes = parentBytes;
    await withInheritedEnvironment({
      [PI_PARENT_LEASE_CAPABILITY_ENV]: capability,
      PA_DEPLOYMENT_ID: parentDeploymentId,
      PA_DEPLOYMENT_DIR: join(root, "deployments", parentDeploymentId),
      PA_TEAM: "builder",
      PA_MODE: "orchestrator",
      PA_REPO: repo,
      PA_TICKET_ID: "PAP-191",
    }, async () => {
      for (const exitCode of [0, 17, 124, 143]) {
        let spawns = 0;
        const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true, timeout: 60 }, stubAdapter({
          onSpawn: () => { spawns += 1; },
          result: (sessionId) => ({ sessionId, exitCode, ...(exitCode === 0 ? {} : { errorMessage: `terminal ${exitCode}` }), metadata: { sessionId } }),
        }));
        assert.equal(result.status, exitCode === 0 ? "success" : "failed", String(exitCode));
        assert.equal(spawns, 1);
        if (exitCode !== 0) {
          assert.match(result.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
          assert.ok((result.reason ?? "").length <= 2_000);
          assert.doesNotMatch(result.reason ?? "", new RegExp(escapeRegExp(capability)));
        }
        assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent");
        if (exitCode === 0) {
          expectedParentBytes = readFileSync(leasePath);
          assert.notDeepEqual(expectedParentBytes, parentBytes);
          assert.equal(inspectRepositoryMutationLease(repo).lease?.authorityChildDeploymentId, result.deploymentId);
        }
        assert.deepEqual(readFileSync(leasePath), expectedParentBytes);
      }
    });
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: capability }).status, "released");
  });
});

test("PPA foreground builders own the exact repository through every adapter terminal outcome", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    const leasePath = repositoryMutationLeasePath(repo);
    for (const exitCode of [0, 17, 124, 143]) {
      let observedToken = "";
      const adapter = stubAdapter({
        onSpawn: (opts) => {
          const inspection = inspectRepositoryMutationLease(repo);
          assert.equal(inspection.state, "live");
          assert.equal(inspection.lease?.deploymentId, opts.deployId);
          assert.equal(inspection.lease?.canonicalRepoRoot, repo);
          assert.equal(inspection.lease?.runtime, "pi");
          assert.equal(inspection.lease?.preLaunchGitSnapshot.dirty, false);
          assert.equal(opts.repositoryLease?.ownershipToken, inspection.lease?.ownershipToken);
          observedToken = inspection.lease?.ownershipToken ?? "";
          assert.equal(statSync(leasePath).mode & 0o777, 0o600);
          assert.ok(statSync(leasePath).size <= 64 * 1024);
          assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: "not-the-owner" }).status, "token-mismatch");
          assert.equal(inspectRepositoryMutationLease(repo).state, "live");
        },
        result: (sessionId) => ({ sessionId, exitCode, ...(exitCode === 0 ? {} : { errorMessage: `terminal ${exitCode}` }), metadata: { sessionId } }),
      });
      const result = await deployWithPi({ team: "builder", mode: "implement" }, adapter);
      assert.ok(observedToken);
      assert.equal(result.status, exitCode === 0 ? "success" : "failed");
      assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
    }

    const launchFailure = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({ result: () => { throw new Error("launch failed"); } }));
    assert.equal(launchFailure.status, "failed");
    assert.match(launchFailure.reason ?? "", /launch failed/);
    assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
  });
});

test("PPA dirty background rejects pre-spawn while nonAnalyst requirements consult bypasses status and lease admission", async () => {
  await withPiEnv(async (root, gitState) => {
    const repo = join(root, "repo");
    const leasePath = repositoryMutationLeasePath(repo);
    writeFileSync(join(repo, "dirty.txt"), "dirty\n");
    let builderSpawns = 0;
    const rejected = await deployWithPi({ team: "builder", mode: "implement", background: true }, stubAdapter({ onSpawn: () => { builderSpawns += 1; } }));
    assert.equal(rejected.status, "failed");
    assert.match(rejected.reason ?? "", /state=dirty-background/);
    assert.ok((rejected.reason ?? "").length <= 2_000);
    assert.equal(builderSpawns, 0);
    assert.equal(existsSync(leasePath), false);

    writeFileSync(leasePath, "live evidence must remain byte-identical\n", { mode: 0o600 });
    const before = readFileSync(leasePath, "utf8");
    const commandOffset = gitState.readCommands().length;
    let requirementsSpawns = 0;
    const launched = await deployWithPi({ team: "requirements", mode: "consult", background: true }, stubAdapter({ onSpawn: (opts) => {
      requirementsSpawns += 1;
      assert.equal(opts.executionPlan?.repositoryAdmission.access, "read-only");
      assert.equal(opts.repositoryLease, undefined);
    } }));
    assert.equal(launched.status, "success", launched.reason);
    assert.equal(requirementsSpawns, 1);
    assert.equal(readFileSync(leasePath, "utf8"), before);
    assert.equal(gitState.readCommands().slice(commandOffset).some((args) => args[0] === "status"), false);
    assert.deepEqual(gitState.readOperations(), []);
  });
});

test("PPA re-reads clean-to-dirty state after planning before background or foreground spawn", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    const leasePath = repositoryMutationLeasePath(repo);
    let backgroundSpawns = 0;
    const background = await deployWithPi({ team: "builder", mode: "implement", background: true }, stubAdapter({
      onDescribe: () => writeFileSync(join(repo, "arrived-after-plan.txt"), "dirty\n"),
      onSpawn: () => { backgroundSpawns += 1; },
    }));
    assert.equal(background.status, "failed");
    assert.match(background.reason ?? "", /state=dirty-background/);
    assert.equal(backgroundSpawns, 0);
    assert.equal(existsSync(leasePath), false);

    rmSync(join(repo, "arrived-after-plan.txt"));
    let foregroundSpawns = 0;
    const foreground = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({
      onDescribe: () => writeFileSync(join(repo, "arrived-after-plan.txt"), "dirty\n"),
      onSpawn: (opts) => {
        foregroundSpawns += 1;
        const snapshot = opts.executionPlan?.repositoryAdmission.gitSnapshot;
        const leaseSnapshot = inspectRepositoryMutationLease(repo).lease?.preLaunchGitSnapshot;
        const primer = readFileSync(opts.primerPath, "utf8");
        assert.equal(snapshot?.dirty, true);
        assert.equal(snapshot?.untrackedCount, 1);
        assert.deepEqual(snapshot, leaseSnapshot);
        assert.match(snapshot?.statusSummary ?? "", /arrived-after-plan\.txt/);
        assert.match(primer, /Mandatory Dirty Repository Intent Contract/);
        assert.match(primer, /Immediately before acting on approval, re-read the branch, HEAD, and full Git status/);
        assert.match(primer, /arrived-after-plan\.txt/);
      },
    }));
    assert.equal(foreground.status, "success", foreground.reason);
    assert.equal(foregroundSpawns, 1);
    assert.equal(existsSync(leasePath), false);
  });
});

test("PPA dirty-to-changed branch, HEAD, and status drift stays consistent across plan, primer, and lease", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    writeFileSync(join(repo, "dirty-before-plan.txt"), "initial dirty\n");
    const initialHead = git(["rev-parse", "HEAD"], repo);
    let finalHead = "";
    const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({
      onDescribe: () => {
        git(["checkout", "-b", "feature/post-plan-drift"], repo);
        git(["commit", "--allow-empty", "-m", "post-plan head drift"], repo);
        writeFileSync(join(repo, "changed-after-plan.txt"), "changed dirty state\n");
        finalHead = git(["rev-parse", "HEAD"], repo);
      },
      onSpawn: (opts) => {
        const snapshot = opts.executionPlan?.repositoryAdmission.gitSnapshot;
        const leaseSnapshot = inspectRepositoryMutationLease(repo).lease?.preLaunchGitSnapshot;
        const primer = readFileSync(opts.primerPath, "utf8");
        assert.notEqual(finalHead, initialHead);
        assert.equal(snapshot?.branch, "feature/post-plan-drift");
        assert.equal(snapshot?.head, finalHead);
        assert.equal(snapshot?.untrackedCount, 2);
        assert.deepEqual(snapshot, leaseSnapshot);
        assert.match(snapshot?.statusSummary ?? "", /dirty-before-plan\.txt/);
        assert.match(snapshot?.statusSummary ?? "", /changed-after-plan\.txt/);
        assert.match(primer, new RegExp(`- HEAD: ${finalHead}`));
        assert.match(primer, /- Branch: feature\/post-plan-drift/);
        assert.match(primer, /changed-after-plan\.txt/);
      },
    }));
    assert.equal(result.status, "success", result.reason);
    assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
  });
});

test("owned linked-worktree slots reconcile branch, HEAD, staged, unstaged, and untracked preflight drift before spawn", async () => {
  for (const drift of ["branch", "head", "staged", "unstaged", "untracked"] as const) {
    await withPiEnv(async (root) => {
      const primary = join(root, "repo");
      const worktree = join(root, `owned-preflight-${drift}`);
      execFileSync(REAL_GIT, ["worktree", "add", "-b", `feature/PAP-195-owned-${drift}`, worktree], { cwd: primary, stdio: "ignore" });
      process.chdir(worktree);
      const launch = captureRepositoryGitSnapshot(worktree);
      let preflights = 0;
      let spawns = 0;
      const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-195" }, stubAdapter({
        preflight: async () => {
          preflights += 1;
          applyPreflightGitDrift(worktree, drift);
        },
        onSpawn: (opts) => {
          spawns += 1;
          const observed = captureRepositoryGitSnapshot(worktree);
          const planSnapshot = opts.executionPlan?.repositoryAdmission.gitSnapshot;
          const lease = inspectRepositoryMutationLease(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktree, slot: "implement" }).lease!;
          assert.ok(planSnapshot, `${drift}: spawn plan snapshot`);
          assert.equal(repositoryGitSnapshotsEqual(planSnapshot!, observed), true, `${drift}: spawn plan snapshot`);
          assert.deepEqual(lease.authorityGitSnapshot, planSnapshot, `${drift}: current authority snapshot`);
          assert.deepEqual(lease.preLaunchGitSnapshot, launch, `${drift}: immutable launch snapshot`);
          assert.match(
            readFileSync(opts.primerPath, "utf8"),
            new RegExp(`- Git: branch=${escapeRegExp(observed.branch)}, head=${observed.head}, staged=${observed.stagedCount}, unstaged=${observed.unstagedCount}, untracked=${observed.untrackedCount}`),
            `${drift}: primer snapshot`,
          );
        },
      }));
      assert.equal(result.status, "success", `${drift}: ${result.reason ?? ""}`);
      assert.equal(preflights, 1, drift);
      assert.equal(spawns, 1, drift);
      assert.equal(inspectRepositoryMutationLease(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktree, slot: "implement" }).state, "absent", drift);
    });
  }
});

test("borrowed linked-worktree children reject branch, HEAD, staged, unstaged, and untracked preflight drift before spawn", async () => {
  for (const drift of ["branch", "head", "staged", "unstaged", "untracked"] as const) {
    await withPiEnv(async (root) => {
      const primary = join(root, "repo");
      const worktree = join(root, `borrowed-preflight-${drift}`);
      const branch = `feature/PAP-195-borrowed-${drift}`;
      execFileSync(REAL_GIT, ["worktree", "add", "-b", branch, worktree], { cwd: primary, stdio: "ignore" });
      process.chdir(worktree);
      const parentDeploymentId = `d-parent-preflight-${drift}`;
      const parentDir = join(root, "deployments", parentDeploymentId);
      mkdirSync(parentDir, { recursive: true });
      const parent = acquireRepositoryMutationLease({
        canonicalRepoKey: "pa-platform", canonicalRepoRoot: primary, worktreeRoot: worktree,
        deploymentId: parentDeploymentId, deploymentDirectory: parentDir, runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", ticket: "PAP-195",
      });
      assert.equal(parent.status, "acquired", drift);
      if (parent.status !== "acquired") return;
      markParentRunning(parentDeploymentId);
      const parentPath = repositoryMutationLeasePath(worktree);
      const parentBytes = readFileSync(parentPath);
      await withInheritedEnvironment({
        [PI_PARENT_LEASE_CAPABILITY_ENV]: parent.lease.ownershipToken,
        PA_DEPLOYMENT_ID: parentDeploymentId,
        PA_DEPLOYMENT_DIR: parentDir,
        PA_TEAM: "builder",
        PA_MODE: "orchestrator",
        PA_REPO: primary,
        PA_TICKET_ID: "PAP-195",
      }, async () => {
        let preflights = 0;
        let spawns = 0;
        const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-195", background: true, timeout: 60 }, stubAdapter({
          preflight: async () => {
            preflights += 1;
            applyPreflightGitDrift(worktree, drift);
          },
          onSpawn: () => { spawns += 1; },
        }));
        assert.equal(result.status, "failed", drift);
        assert.equal(preflights, 1, drift);
        assert.equal(spawns, 0, drift);
        assert.match(result.reason ?? "", /pre-spawn-reread/, drift);
        assert.match(result.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s, drift);
        assert.ok((result.reason ?? "").length <= 2_000, drift);
        assert.equal(inspectRepositoryMutationBorrower(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktree }).state, "absent", drift);
        assert.deepEqual(readFileSync(parentPath), parentBytes, drift);
      });
      assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: primary, worktreeRoot: worktree, slot: "orchestrator", ownershipToken: parent.lease.ownershipToken }).status, "released", drift);
    });
  }
});

test("owned linked-worktree launch rejects equal-snapshot Git metadata identity drift and safely finalizes without spawn", async () => {
  for (const drift of ["git-dir", "common-dir"] as const) {
    await withPiEnv(async (root) => {
      const primary = join(root, "repo");
      const worktree = join(root, `owned-metadata-${drift}`);
      execFileSync(REAL_GIT, ["worktree", "add", "-b", `feature/PAP-195-owned-metadata-${drift}`, worktree], { cwd: primary, stdio: "ignore" });
      process.chdir(worktree);
      const plannedSnapshot = captureRepositoryGitSnapshot(worktree);
      const metadata = preparePreflightMetadataDrift(root, worktree, drift);
      const leasePath = repositoryMutationLeasePath(worktree, "implement");
      let spawns = 0;
      try {
        const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-195" }, stubAdapter({
          preflight: async () => {
            metadata.apply();
            assert.equal(repositoryGitSnapshotsEqual(plannedSnapshot, captureRepositoryGitSnapshot(worktree)), true, `${drift}: snapshot fixture`);
          },
          onSpawn: () => { spawns += 1; },
        }));
        assert.equal(result.status, "failed", drift);
        assert.match(result.reason ?? "", drift === "git-dir" ? /Git directory changed after planning/ : /Git common directory changed after planning/, drift);
        assert.equal(spawns, 0, drift);
        assert.equal(existsSync(leasePath), false, `${drift}: matching owned authority finalized`);
      } finally {
        metadata.restore();
      }
    });
  }
});

test("borrowed linked-worktree launch rejects equal-snapshot Git metadata identity drift and safely finalizes without spawn", async () => {
  for (const drift of ["git-dir", "common-dir"] as const) {
    await withPiEnv(async (root) => {
      const primary = join(root, "repo");
      const worktree = join(root, `borrowed-metadata-${drift}`);
      const branch = `feature/PAP-195-borrowed-metadata-${drift}`;
      execFileSync(REAL_GIT, ["worktree", "add", "-b", branch, worktree], { cwd: primary, stdio: "ignore" });
      process.chdir(worktree);
      const plannedSnapshot = captureRepositoryGitSnapshot(worktree);
      const metadata = preparePreflightMetadataDrift(root, worktree, drift);
      const parentDeploymentId = `d-parent-metadata-${drift}`;
      const parentDir = join(root, "deployments", parentDeploymentId);
      mkdirSync(parentDir, { recursive: true });
      const parent = acquireRepositoryMutationLease({
        canonicalRepoKey: "pa-platform", canonicalRepoRoot: primary, worktreeRoot: worktree,
        deploymentId: parentDeploymentId, deploymentDirectory: parentDir, runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", ticket: "PAP-195",
      });
      assert.equal(parent.status, "acquired", drift);
      if (parent.status !== "acquired") return;
      markParentRunning(parentDeploymentId);
      const parentPath = repositoryMutationLeasePath(worktree);
      const borrowerPath = repositoryMutationBorrowerPath(worktree);
      const parentBytes = readFileSync(parentPath);
      try {
        await withInheritedEnvironment({
          [PI_PARENT_LEASE_CAPABILITY_ENV]: parent.lease.ownershipToken,
          PA_DEPLOYMENT_ID: parentDeploymentId,
          PA_DEPLOYMENT_DIR: parentDir,
          PA_TEAM: "builder",
          PA_MODE: "orchestrator",
          PA_REPO: primary,
          PA_TICKET_ID: "PAP-195",
        }, async () => {
          let spawns = 0;
          const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-195", background: true, timeout: 60 }, stubAdapter({
            preflight: async () => {
              metadata.apply();
              assert.equal(repositoryGitSnapshotsEqual(plannedSnapshot, captureRepositoryGitSnapshot(worktree)), true, `${drift}: snapshot fixture`);
            },
            onSpawn: () => { spawns += 1; },
          }));
          assert.equal(result.status, "failed", drift);
          assert.match(result.reason ?? "", /repository-identity/, drift);
          assert.match(result.reason ?? "", drift === "git-dir" ? /Git directory changed after planning/ : /Git common directory changed after planning/, drift);
          assert.match(result.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s, drift);
          assert.equal((result.reason ?? "").length <= 2_000, true, drift);
          assert.equal(spawns, 0, drift);
          assert.equal(existsSync(borrowerPath), false, `${drift}: matching borrower finalized`);
          assert.deepEqual(readFileSync(parentPath), parentBytes, `${drift}: parent authority preserved`);
        });
      } finally {
        metadata.restore();
      }
      assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: primary, worktreeRoot: worktree, slot: "orchestrator", ownershipToken: parent.lease.ownershipToken }).status, "released", drift);
    });
  }
});

test("consumed dirty approval cannot authorize borrower drift introduced during Pi preflight", async () => {
  await withPiEnv(async (root) => {
    const primary = join(root, "repo");
    const worktree = join(root, "borrowed-preflight-dirty-approval");
    const branch = "feature/PAP-195-borrowed-dirty-approval";
    execFileSync(REAL_GIT, ["worktree", "add", "-b", branch, worktree], { cwd: primary, stdio: "ignore" });
    process.chdir(worktree);
    writeFileSync(join(worktree, "README.md"), "# approved dirty work\n");
    const parentDeploymentId = "d-parent-preflight-dirty";
    const parentDir = join(root, "deployments", parentDeploymentId);
    mkdirSync(parentDir, { recursive: true });
    const parent = acquireRepositoryMutationLease({
      canonicalRepoKey: "pa-platform", canonicalRepoRoot: primary, worktreeRoot: worktree,
      deploymentId: parentDeploymentId, deploymentDirectory: parentDir, runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "foreground", ticket: "PAP-195",
    });
    assert.equal(parent.status, "acquired");
    if (parent.status !== "acquired") return;
    markParentRunning(parentDeploymentId);
    const inspection = inspectRepositoryMutationLease(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktree, slot: "orchestrator" });
    assert.ok(inspection.evidenceIdentity);
    const approval: RepositoryDirtyBorrowApproval = {
      schemaVersion: 1,
      receiptId: "preflight-dirty-receipt",
      approvalReference: "preflight-dirty-approval",
      approvedAt: new Date().toISOString(),
      action: "preserve-and-continue",
      parentDeploymentId,
      parentDeploymentDirectory: parentDir,
      parentProcessFingerprint: parent.lease.processFingerprint,
      parentLeaseEvidenceIdentity: inspection.evidenceIdentity!,
      canonicalRepoKey: "pa-platform",
      canonicalRepoRoot: primary,
      worktreeRoot: worktree,
      ticket: "PAP-195",
      branch,
      snapshot: parent.lease.preLaunchGitSnapshot,
      classifications: [{ path: "README.md", classification: "active-ticket-preserved" }],
      plannedNewPaths: [],
    };
    const approvalPath = publishRepositoryDirtyBorrowApproval(approval);
    const parentPath = repositoryMutationLeasePath(worktree);
    const parentBytes = readFileSync(parentPath);
    await withInheritedEnvironment({
      [PI_PARENT_LEASE_CAPABILITY_ENV]: parent.lease.ownershipToken,
      PA_DEPLOYMENT_ID: parentDeploymentId,
      PA_DEPLOYMENT_DIR: parentDir,
      PA_TEAM: "builder",
      PA_MODE: "orchestrator",
      PA_REPO: primary,
      PA_TICKET_ID: "PAP-195",
    }, async () => {
      let spawns = 0;
      const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-195", background: true, timeout: 60 }, stubAdapter({
        preflight: async () => { writeFileSync(join(worktree, "outside-approved-scope.txt"), "arrived during preflight\n"); },
        onSpawn: () => { spawns += 1; },
      }));
      assert.equal(result.status, "failed");
      assert.equal(spawns, 0);
      assert.equal(existsSync(approvalPath), false, "the one-use dirty approval must remain consumed");
      assert.match(result.reason ?? "", /pre-spawn-reread/);
      assert.match(result.reason ?? "", /fresh one-use Sinh approval/);
      assert.match(result.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.equal(readFileSync(join(worktree, "outside-approved-scope.txt"), "utf8"), "arrived during preflight\n", "rejection preserves drift rather than repairing it");
      assert.equal(inspectRepositoryMutationBorrower(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktree }).state, "absent");
      assert.deepEqual(readFileSync(parentPath), parentBytes);
    });
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: primary, worktreeRoot: worktree, slot: "orchestrator", ownershipToken: parent.lease.ownershipToken }).status, "released");
  });
});



test("PPA background launcher requires authenticated supervisor handoff and releases failed handoffs", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    let handedOffToken = "";
    const accepted = await deployWithPi({ team: "builder", mode: "implement", background: true }, stubAdapter({
      onSpawn: (opts) => { handedOffToken = opts.repositoryLease?.ownershipToken ?? ""; },
      result: (sessionId) => ({ sessionId, exitCode: 0, metadata: { sessionId, pending: true, supervisorPid: process.pid, repositoryLeaseTransferred: true } }),
    }));
    assert.equal(accepted.status, "pending", accepted.reason);
    assert.equal(inspectRepositoryMutationLease(repo).lease?.ownershipToken, handedOffToken);
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: handedOffToken }).status, "released");

    const rejected = await deployWithPi({ team: "builder", mode: "implement", background: true }, stubAdapter({
      result: (sessionId) => ({ sessionId, exitCode: 0, metadata: { sessionId, pending: true, supervisorPid: process.pid } }),
    }));
    assert.equal(rejected.status, "failed");
    assert.match(rejected.reason ?? "", /did not authenticate repository ownership transfer/);
    assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
  });
});

test("50 PPA same-root builder contenders produce exactly one owner and one spawn", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    let releaseFirst!: () => void;
    let spawns = 0;
    const held = new Promise<SpawnResult>((resolve) => { releaseFirst = () => resolve({ sessionId: "authoritative-session-id", exitCode: 0, metadata: { sessionId: "authoritative-session-id" } }); });
    const firstAdapter = stubAdapter({ onSpawn: () => { spawns += 1; }, result: () => held });
    const first = deployWithPi({ team: "builder", mode: "implement" }, firstAdapter);
    while (spawns === 0) await nextTick();
    assert.equal(inspectRepositoryMutationLease(repo).state, "live");

    const rejectedAdapter = (runtime: "pi"): RuntimeAdapter => ({
      name: runtime,
      defaultModel: "",
      sessionFileName: "session-id-pi.txt",
      installHooks() {},
      spawn() { spawns += 1; return { exitCode: 0 }; },
      resume() { spawns += 1; return { exitCode: 0 }; },
      extractActivity() { return []; },
      describeTools() { return { runtime, markdown: "stub" }; },
    });
    const contenders = Array.from({ length: 49 }, () => deployWithPi({ team: "builder", mode: "implement" }, rejectedAdapter("pi")));
    const outcomes = await Promise.all(contenders);
    assert.equal(outcomes.every((outcome) => outcome.status === "failed"), true);
    for (const outcome of outcomes) {
      assert.match(outcome.reason ?? "", /live or unreconciled legacy ownership blocks takeover/);
      {
        assert.match(outcome.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
        assert.equal((outcome.reason ?? "").includes(repo), false);
      }
    }
    assert.equal(outcomes.every((outcome) => (outcome.reason ?? "").length <= 2_000), true);
    assert.equal(spawns, 1);
    assert.equal(inspectRepositoryMutationLease(repo).state, "live");
    releaseFirst();
    assert.equal((await first).status, "success");
    assert.equal(inspectRepositoryMutationLease(repo).state, "absent");
  });
});

test("one live inherited child excludes 50 sibling and unrelated PPA spawns, then the next authenticated child enters", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["checkout", "-b", "feature/PAP-191-sibling-test"], repo);
    const parentDeploymentId = "d-parent-sibling";
    const acquired = acquireRepositoryMutationLease({
      canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId: parentDeploymentId,
      deploymentDirectory: join(root, "deployments", parentDeploymentId), runtime: "pi", team: "builder", mode: "orchestrator",
    });
    assert.equal(acquired.status, "acquired");
    if (acquired.status !== "acquired") return;
    markParentRunning(parentDeploymentId);
    const capability = acquired.lease.ownershipToken;
    const parentBytes = readFileSync(repositoryMutationLeasePath(repo));
    await withInheritedEnvironment({
      [PI_PARENT_LEASE_CAPABILITY_ENV]: capability,
      PA_DEPLOYMENT_ID: parentDeploymentId,
      PA_DEPLOYMENT_DIR: join(root, "deployments", parentDeploymentId),
      PA_TEAM: "builder",
      PA_MODE: "orchestrator",
      PA_REPO: repo,
      PA_TICKET_ID: "PAP-191",
    }, async () => {
      let releaseFirst!: () => void;
      let spawns = 0;
      const held = new Promise<SpawnResult>((resolve) => { releaseFirst = () => resolve({ sessionId: "authoritative-session-id", exitCode: 0, metadata: { sessionId: "authoritative-session-id" } }); });
      const first = deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true, timeout: 60 }, stubAdapter({
        onSpawn: () => { spawns += 1; },
        result: () => held,
      }));
      while (spawns === 0) await nextTick();
      assert.equal(inspectRepositoryMutationBorrower(repo).state, "live");

      const rejectedAdapter = (runtime: "pi"): RuntimeAdapter => ({
        name: runtime,
        defaultModel: "",
        sessionFileName: "session-id-pi.txt",
        installHooks() {},
        spawn() { spawns += 1; return { exitCode: 0 }; },
        resume() { spawns += 1; return { exitCode: 0 }; },
        extractActivity() { return []; },
        describeTools() { return { runtime, markdown: "stub" }; },
      });
      const contenders = Array.from({ length: 50 }, () => deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true, timeout: 60 }, rejectedAdapter("pi")));
      const outcomes = await Promise.all(contenders);
      assert.equal(outcomes.every((outcome) => outcome.status === "failed"), true);
      assert.equal(spawns, 1);
      assert.deepEqual(readFileSync(repositoryMutationLeasePath(repo)), parentBytes);

      releaseFirst();
      const firstResult = await first;
      assert.equal(firstResult.status, "success");
      assert.equal(inspectRepositoryMutationBorrower(repo).state, "absent");
      const afterFirst = readFileSync(repositoryMutationLeasePath(repo));
      assert.notDeepEqual(afterFirst, parentBytes);
      assert.equal(inspectRepositoryMutationLease(repo).lease?.authorityChildDeploymentId, firstResult.deploymentId);
      const next = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-191", background: true, timeout: 60 }, stubAdapter({ onSpawn: () => { spawns += 1; } }));
      assert.equal(next.status, "success", next.reason);
      assert.equal(spawns, 2);
      assert.notDeepEqual(readFileSync(repositoryMutationLeasePath(repo)), afterFirst);
      assert.equal(inspectRepositoryMutationLease(repo).lease?.authorityChildDeploymentId, next.deploymentId);
    });
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: repo, ownershipToken: capability }).status, "released");
  });
});

test("abnormal parent exit retains live and stale-unreconciled borrower exclusion without force takeover", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    git(["checkout", "-b", "feature/PAP-191-abnormal-parent"], repo);
    const parent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    assert.ok(parent.pid);
    assert.ok(child.pid);
    try {
      const acquired = acquireRepositoryMutationLease({
        canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo, deploymentId: "d-abnormal-parent",
        deploymentDirectory: join(root, "parent"), runtime: "pi", team: "builder", mode: "orchestrator", pid: parent.pid,
      });
      assert.equal(acquired.status, "acquired");
      if (acquired.status !== "acquired") return;
      markParentRunning("d-abnormal-parent");
      const registration = registerRepositoryMutationBorrower({
        capability: acquired.lease.ownershipToken, canonicalRepoKey: "pa-platform", canonicalRepoRoot: repo,
        parentDeploymentId: "d-abnormal-parent", deploymentId: "d-live-child", deploymentDirectory: join(root, "child"),
        runtime: "pi", team: "builder", mode: "implement", launchMode: "background", ticket: "PAP-191",
        branch: "feature/PAP-191-abnormal-parent", timeoutSeconds: 60, pid: child.pid,
      });
      assert.equal(registration.status, "registered");
      parent.kill("SIGKILL");
      await new Promise<void>((resolve) => parent.once("close", () => resolve()));
      assert.equal(inspectRepositoryMutationLease(repo).state, "stale");
      assert.equal(inspectRepositoryMutationBorrower(repo).state, "live");

      let spawns = 0;
      const adapterFor = (runtime: "pi"): RuntimeAdapter => ({
        name: runtime, defaultModel: "",
        sessionFileName: "session-id-pi.txt",
        allocateSessionId: () => "authoritative-session-id",
        installHooks() {}, spawn(opts) { spawns += 1; return { sessionId: opts.sessionId, exitCode: 0, metadata: { sessionId: opts.sessionId } }; }, resume(opts) { spawns += 1; return { sessionId: opts.sessionId, exitCode: 0, metadata: { sessionId: opts.sessionId } }; },
        extractActivity() { return []; }, describeTools() { return { runtime, markdown: "stub" }; },
      });
      const ownerBytes = readFileSync(repositoryMutationLeasePath(repo));
      const borrowerBytes = readFileSync(repositoryMutationBorrowerPath(repo));
      for (const force of [false, true]) {
        const ppa = await deployWithPi({ team: "builder", mode: "implement", force }, adapterFor("pi"));
        assert.equal(ppa.status, "failed");
        assert.match(ppa.reason ?? "", /live or unreconciled legacy ownership blocks takeover/);
        assert.deepEqual(readFileSync(repositoryMutationLeasePath(repo)), ownerBytes);
        assert.deepEqual(readFileSync(repositoryMutationBorrowerPath(repo)), borrowerBytes);
      }
      assert.equal(spawns, 0);

      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
      assert.equal(inspectRepositoryMutationBorrower(repo).state, "stale");
      const recovered = await deployWithPi({ team: "builder", mode: "implement", force: true }, adapterFor("pi"));
      assert.equal(recovered.status, "failed", recovered.reason);
      assert.match(recovered.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.equal(spawns, 0);
      assert.deepEqual(readFileSync(repositoryMutationLeasePath(repo)), ownerBytes);
      assert.deepEqual(readFileSync(repositoryMutationBorrowerPath(repo)), borrowerBytes);
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });
});


async function withSelectionAliasFixture(holder: "owner" | "borrower" | "absent", callback: (fixture: {
  root: string; canonical: string; selected: string; dependencies: PiDeployDependencies;
  statusCalls: string[][]; setTeam: (name: string, filename?: string) => void;
}) => Promise<void>): Promise<void> {
  await withPiEnv(async (root, gitState) => {
    const canonical = join(root, "repo"); const selected = join(root, "selected");
    const branch = "feature/PAP-234-alias";
    execFileSync(REAL_GIT, ["worktree", "add", "-b", branch, selected], { cwd: canonical, stdio: "ignore" });
    const head = git(["rev-parse", "HEAD"], selected);
    const ticketPath = join(root, "tickets", "PAP-234.json");
    writeFileSync(ticketPath, JSON.stringify({ id: "PAP-234", project: "pa-platform", title: "alias", linkedBranches: [{ repo: "pa-platform", branch, state: "materialized", baseSha: head, headSha: head }] }));
    const setTeam = (name: string, filename = "requirements") => writeFileSync(join(root, "teams", `${filename}.yaml`), `name: ${name}\ndescription: Alias fixture\nobjective: Inspect\nagents: []\ndeploy_modes:\n  - id: consult\n    label: Consult\n    require_ticket: true\n`);
    setTeam("requirements"); setTeam("learner", "learner");
    const snapshot = captureRepositoryGitSnapshot(selected);
    const fingerprint = readProcessFingerprint(process.pid)!;
    const gitDir = git(["rev-parse", "--absolute-git-dir"], selected);
    const gitCommonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], selected);
    const authorityPath = holder === "owner" ? repositoryMutationLeasePath(selected) : repositoryMutationBorrowerPath(selected);
    // Synthetic fixture-only evidence: no acquisition API or production authority.
    if (holder !== "absent") {
      const deploymentId = holder === "owner" ? "d-aabbcc" : "d-ddeeff";
      const mode = holder === "owner" ? "orchestrator" : "implement";
      appendRegistryEvent({ deployment_id: deploymentId, team: "builder", mode, runtime: "pi", binary: "ppa", event: "started", timestamp: new Date().toISOString(), ticket_id: "PAP-234", repo: selected, repo_root: canonical, worktree_root: selected });
      const identity = { schemaVersion: 1 as const, canonicalRepoKey: "pa-platform", canonicalRepoRoot: canonical, worktreeRoot: selected, deploymentId, deploymentDirectory: join(root, "deployments", deploymentId), runtime: "pi" as const, team: "builder" as const, ticket: "PAP-234", processFingerprint: fingerprint };
      const authority: RepositoryMutationLease | RepositoryMutationBorrower = holder === "owner"
        ? { ...identity, mode: "orchestrator", slot: "orchestrator", launchMode: "foreground", ownershipToken: "fixture-owner", acquiredAt: new Date().toISOString(), preLaunchGitSnapshot: snapshot, repositoryGitDir: gitDir, repositoryGitCommonDir: gitCommonDir }
        : { ...identity, mode: "implement", launchMode: "background", borrowerToken: "fixture-borrower", parentDeploymentId: "d-aabbcc", parentProcessFingerprint: fingerprint, branch, registeredAt: new Date().toISOString(), timeoutSeconds: 60, launchGitSnapshot: snapshot };
      writeFileSync(authorityPath, JSON.stringify(authority));
      const inspection = { getProcessFingerprint: readProcessFingerprint, worktreeRoot: selected, repositoryGitDir: gitDir };
      assert.equal(holder === "owner" ? inspectRepositoryMutationLease(canonical, inspection).state : inspectRepositoryMutationBorrower(canonical, inspection).state, "live");
    }
    const authorityBytes = holder === "absent" ? undefined : readFileSync(authorityPath);
    const ticketBytes = readFileSync(ticketPath); const projectBytes = readFileSync(join(selected, "README.md"));
    const operations: string[] = []; const statusCalls: string[][] = [];
    const treehouse = new TreehouseClient({ run(args, cwd) {
      assert.equal(cwd, canonical); statusCalls.push([...args]); assert.deepEqual(args, ["status", "--json"]);
      return { status: 0, stdout: Buffer.from(JSON.stringify([{ path: selected, status: "leased", lease_id: "lease-234", lease_holder: "pa:pa-platform:PAP-234" }])), stderr: Buffer.alloc(0) };
    } });
    const originalUpdate = TicketStore.prototype.update; const originalComment = TicketStore.prototype.comment; const originalGet = TreehouseClient.prototype.getLease;
    TicketStore.prototype.update = function () { operations.push("ticket-write"); throw new Error("forbidden ticket write"); };
    TicketStore.prototype.comment = function () { operations.push("ticket-write"); throw new Error("forbidden ticket comment"); };
    TreehouseClient.prototype.getLease = function () { operations.push("allocation"); throw new Error("forbidden allocation"); };
    try {
      await callback({ root, canonical, selected, dependencies: { treehouse, observeOperation: (op) => operations.push(op) }, statusCalls, setTeam });
      assert.deepEqual(operations.filter((op) => op !== "runtime-spawn"), [], "zero checkout/branch/slot/permit/lineage/ticket writes");
      assert.deepEqual(captureRepositoryGitSnapshot(selected), snapshot);
      assert.deepEqual(readFileSync(ticketPath), ticketBytes); assert.deepEqual(readFileSync(join(selected, "README.md")), projectBytes);
      if (authorityBytes) assert.deepEqual(readFileSync(authorityPath), authorityBytes, "selection preserves live authority bytes");
      else for (const path of [repositoryMutationLeasePath(selected), repositoryMutationLeasePath(selected, "implement"), repositoryMutationBorrowerPath(selected)]) assert.equal(existsSync(path), false);
      assert.ok(gitState.readOperations().every((args) => args[0] === "worktree" && args[1] === "list"), "zero branch or checkout lifecycle actions");
    } finally {
      TicketStore.prototype.update = originalUpdate; TicketStore.prototype.comment = originalComment; TreehouseClient.prototype.getLease = originalGet;
    }
  });
}

for (const holder of ["owner", "borrower"] as const) test(`ticket-worktree resolved non-locking alias rejects alongside live builder ${holder}`, async () => {
  await withSelectionAliasFixture(holder, async ({ selected, dependencies, setTeam, statusCalls }) => {
    const request = { team: "requirements", mode: "consult", ticket: "PAP-234", ticketWorktree: true, timeout: 60 };
    let preflights = 0; const spawned: SpawnOpts[] = []; const resumed: SpawnOpts[] = [];
    const adapter = stubAdapter({ preflight: async () => { preflights += 1; }, onSpawn: (opts) => spawned.push(opts), onResume: (opts) => resumed.push(opts) });
    const allowed = await deployWithPi(request, adapter, undefined, dependencies);
    assert.equal(allowed.status, "success", allowed.reason);
    assert.equal(spawned[0]?.executionPlan?.team, "requirements");
    assert.equal(spawned[0]?.executionPlan?.repositoryAdmission.access, "read-only");
    assert.equal(spawned[0]?.executionPlan?.repositoryCwd, selected);
    setTeam("learner");
    for (const extra of [{}, { background: true }, { dryRun: true }, { resume: allowed.deploymentId! }]) {
      const rejected = await deployWithPi({ ...request, ...extra }, adapter, undefined, dependencies);
      assert.equal(rejected.status, "failed"); assert.match(rejected.reason ?? "", /non-locking access cannot coexist/);
      assert.match(rejected.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.ok((rejected.reason?.length ?? 0) <= 2_000);
    }
    assert.equal(preflights, 1); assert.equal(spawned.length, 1); assert.equal(resumed.length, 0);
    // Actual read-only identity remains allowed even with a non-locking filename.
    setTeam("requirements", "learner");
    const reverseAlias = await deployWithPi({ ...request, team: "learner" }, adapter, undefined, dependencies);
    assert.equal(reverseAlias.status, "success", reverseAlias.reason);
    assert.equal(spawned.at(-1)?.executionPlan?.team, "requirements");
    assert.equal(spawned.at(-1)?.executionPlan?.repositoryAdmission.access, "read-only");
    setTeam("builder"); const reads = statusCalls.length;
    const builder = await deployWithPi(request, adapter, undefined, dependencies);
    assert.equal(builder.status, "failed"); assert.match(builder.reason ?? "", /resolved builder team/);
    assert.equal(statusCalls.length, reads, "resolved builder still rejects before any status/capacity action");
    assert.equal(preflights, 2); assert.equal(spawned.length, 2);
  });
});

test("ticket-worktree alias plan/access consistency and resolved-identity rereads reject drift", async () => {
  await withSelectionAliasFixture("absent", async ({ canonical, selected, dependencies, setTeam }) => {
    const request = { team: "requirements", mode: "consult", ticket: "PAP-234", ticketWorktree: true, timeout: 60 };
    setTeam("learner");
    const spawned: SpawnOpts[] = []; let preflights = 0;
    const adapter = stubAdapter({ preflight: async () => { preflights += 1; }, onSpawn: (opts) => spawned.push(opts) });
    const allowed = await deployWithPi(request, adapter, undefined, dependencies);
    assert.equal(allowed.status, "success", allowed.reason);
    assert.equal(spawned[0]?.executionPlan?.team, "learner"); assert.equal(spawned[0]?.executionPlan?.repositoryAdmission.access, "non-locking");
    assert.equal(spawned[0]?.executionPlan?.repositoryCwd, selected);
    // Same access classification is insufficient: bind the resolved team name.
    const authentication = authenticateTicketWorktreeSelection(request, "consult", canonical, dependencies);
    setTeam("planner");
    assert.throws(() => authentication.reread(), /changed after selection/);
    assert.throws(() => authenticateTicketWorktreeSelection(request, "consult", canonical, dependencies, "learner"), /resolved team identity changed/);
    for (const dryRun of [false, true]) {
      setTeam("learner");
      const changed = await deployWithPi({ ...request, dryRun }, stubAdapter({
        onDescribe: () => setTeam("planner"), preflight: async () => { preflights += 1; }, onSpawn: (opts) => spawned.push(opts),
      }), undefined, dependencies);
      assert.equal(changed.status, "failed"); assert.match(changed.reason ?? "", /resolved team identity changed/);
      assert.match(changed.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.ok((changed.reason?.length ?? 0) <= 2_000);
    }
    assert.equal(preflights, 1); assert.equal(spawned.length, 1);
    setTeam("requirements");
    const preflightDrift = await deployWithPi({ ...request, resume: allowed.deploymentId! }, stubAdapter({
      preflight: async () => { preflights += 1; setTeam("learner"); }, onResume: (opts) => spawned.push(opts),
    }), undefined, dependencies);
    assert.equal(preflightDrift.status, "failed"); assert.match(preflightDrift.reason ?? "", /resolved team identity changed/);
    assert.equal(preflights, 2); assert.equal(spawned.length, 1, "post-preflight reread blocks resume");
  });
});

test("explicit ticket selection projects foreground/background/dry-run roots without acquiring or mutating authority", async () => {
  await withPiEnv(async (root) => {
    const canonical = join(root, "repo");
    const selected = join(root, "selected");
    const branch = "feature/PAP-234-selection";
    git(["worktree", "add", "-b", branch, selected], canonical);
    const head = git(["rev-parse", "HEAD"], selected);
    const ticketPath = join(root, "tickets", "PAP-234.json");
    writeFileSync(ticketPath, JSON.stringify({ id: "PAP-234", project: "pa-platform", title: "selection", linkedBranches: [{ repo: "pa-platform", branch, state: "materialized", baseSha: head, headSha: head }] }));
    writeFileSync(join(selected, "README.md"), "dirty inspection checkout\n");
    const before = captureRepositoryGitSnapshot(selected);
    const ticketBefore = readFileSync(ticketPath);
    const calls: string[][] = [];
    const operations: string[] = [];
    const treehouse = new TreehouseClient({ run(args, cwd) {
      calls.push([...args]); assert.equal(cwd, canonical);
      return { status: 0, stdout: Buffer.from(JSON.stringify([{ path: selected, status: "leased", lease_id: "lease-234", lease_holder: "pa:pa-platform:PAP-234" }])), stderr: Buffer.alloc(0) };
    } });
    const spawned: SpawnOpts[] = [];
    let preflights = 0;
    const adapter = stubAdapter({ preflight: async () => { preflights += 1; }, onSpawn: (opts) => spawned.push(opts) });
    for (const background of [false, true]) {
      const result = await deployWithPi({ team: "requirements", mode: "consult", ticket: "PAP-234", ticketWorktree: true, repo: "pa-platform", background }, adapter, undefined, { treehouse, observeOperation: (op) => operations.push(op) });
      assert.equal(result.status, "success", result.reason);
      const opts = spawned.at(-1)!; const plan = opts.executionPlan!;
      assert.equal(plan.repositoryCwd, selected); assert.equal(opts.mode, background ? "background" : "foreground");
      assert.equal(plan.repoRoot, canonical);
      for (const path of [plan.worktreeRoot, plan.repositoryCwd, plan.memoryDocumentRoot, plan.environment.PA_REPO, plan.environment.PA_WORKTREE_ROOT, opts.env?.["PA_REPO"], opts.env?.["PA_WORKTREE_ROOT"]]) assert.equal(path, selected);
      assert.equal(plan.ticketWorktreeSelection?.branch, branch); assert.equal(Object.isFrozen(plan.ticketWorktreeSelection), true);
      assert.equal(plan.treehouse, undefined); assert.equal(plan.repositoryAdmission.ownershipIntent, "none");
      for (const key of ["PA_TREEHOUSE_LEASE_ID", "PA_TREEHOUSE_LEASE_HOLDER", "PA_TICKET_SLOT", "PA_REPOSITORY_PERMIT"] as const) assert.equal(plan.environment[key], "");
      const primer = readFileSync(opts.primerPath, "utf8");
      assert.equal(primer.split("## Team\nRequirements\n").length, 2);
      assert.match(primer, /Immutable Ticket Worktree Selection Evidence/);
      assert.match(primer, new RegExp(`^repo_root: ${escapeRegExp(canonical)}$`, "m"));
      for (const field of ["cwd", "repo", "worktree_root"]) assert.match(primer, new RegExp(`^${field}: ${escapeRegExp(selected)}$`, "m"));
      assert.doesNotMatch(primer, /Authority:|ticket_slot=|treehouse return --/);
      const status = queryDeploymentStatus(result.deploymentId!)!;
      assert.equal(status.repo_root, canonical); assert.equal(status.repo, selected); assert.equal(status.worktree_root, selected);
      assert.equal(status.ticket_id, "PAP-234"); assert.equal(status.branch_head_sha, head); assert.equal(status.branch_base_sha, head);
      for (const key of ["builder_authority", "treehouse_path", "treehouse_lease_id", "ticket_slot_id", "repository_permit", "repository_slot"] as const) assert.equal(status[key], undefined);
    }
    const dry = await deployWithPi({ team: "requirements", mode: "analyze", ticket: "PAP-234", ticketWorktree: true, dryRun: true }, adapter, undefined, { treehouse, observeOperation: (op) => operations.push(op) });
    assert.equal(dry.status, "pending", dry.reason);
    const preview = readFileSync(join(getDeployPaths(dry.deploymentId!).deployDir, "primer.md"), "utf8");
    assert.equal(preview.split("## Team\nRequirements\n").length, 2);
    assert.match(preview, /Immutable Ticket Worktree Selection Evidence/);
    assert.match(preview, new RegExp(`^cwd: ${escapeRegExp(selected)}$`, "m"));
    assert.equal(preflights, 2); assert.equal(spawned.length, 2);
    assert.deepEqual(operations, ["runtime-spawn", "runtime-spawn"]);
    assert.ok(calls.every((args) => args.join(" ") === "status --json"));
    assert.deepEqual(captureRepositoryGitSnapshot(selected), before); assert.deepEqual(readFileSync(ticketPath), ticketBefore);
    const runtimeRoots: string[] = [];
    const realAdapter = new PiAdapter({
      cwd: canonical, versionProbe: () => "0.84.4", nativeRegistryProbe: () => undefined,
      runCommand: (_args, opts) => {
        runtimeRoots.push(opts.cwd, opts.env["PA_REPO"]!, opts.env["PA_WORKTREE_ROOT"]!);
        assert.equal(execFileSync(process.execPath, ["-e", "process.stdout.write(process.cwd())"], { cwd: opts.cwd, env: opts.env, encoding: "utf8" }), selected);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    for (const background of [false, true]) {
      const runtime = await deployWithPi({ team: "requirements", mode: "consult", ticket: "PAP-234", ticketWorktree: true, background }, realAdapter, undefined, { treehouse });
      assert.equal(runtime.status, "success", runtime.reason);
    }
    assert.equal(runtimeRoots.length, 6); assert.ok(runtimeRoots.every((path) => path === selected));
    assert.deepEqual(captureRepositoryGitSnapshot(selected), before); assert.deepEqual(readFileSync(ticketPath), ticketBefore);
  });
});

test("ticket-selection resume reauthenticates the same canonical/ticket/physical checkout before preflight", async () => {
  await withPiEnv(async (root) => {
    const canonical = join(root, "repo"); const selected = join(root, "selected"); const branch = "feature/PAP-234-selection";
    git(["worktree", "add", "-b", branch, selected], canonical);
    const head = git(["rev-parse", "HEAD"], selected);
    const ticketPath = join(root, "tickets", "PAP-234.json");
    const ticket = { id: "PAP-234", project: "pa-platform", title: "selection", linkedBranches: [{ repo: "pa-platform", branch, state: "materialized", baseSha: head, headSha: head }] };
    writeFileSync(ticketPath, JSON.stringify(ticket));
    let leasePath = selected; let leaseId = "lease-234";
    const treehouse = new TreehouseClient({ run() { return { status: 0, stdout: Buffer.from(JSON.stringify([{ path: leasePath, status: "leased", lease_id: leaseId, lease_holder: "pa:pa-platform:PAP-234" }])), stderr: Buffer.alloc(0) }; } });
    let preflights = 0; const resumed: SpawnOpts[] = [];
    const adapter = stubAdapter({ preflight: async () => { preflights += 1; }, onResume: (opts) => resumed.push(opts) });
    const request = { team: "requirements", mode: "consult", ticket: "PAP-234", ticketWorktree: true };
    const initial = await deployWithPi(request, adapter, undefined, { treehouse });
    assert.equal(initial.status, "success", initial.reason);
    const resume = { ...request, resume: initial.deploymentId! };
    const success = await deployWithPi(resume, adapter, undefined, { treehouse });
    assert.equal(success.status, "success", success.reason); assert.equal(resumed[0]?.executionPlan?.repositoryCwd, selected);
    assert.equal(resumed[0]?.sessionId, "authoritative-session-id");
    const beforePreflights = preflights;
    const assertRejected = async (override: Partial<typeof resume> = {}) => {
      const failure = await deployWithPi({ ...resume, ...override }, adapter, undefined, { treehouse });
      assert.equal(failure.status, "failed"); assert.ok((failure.reason?.length ?? 0) <= 2_000);
      assert.match(failure.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.equal(preflights, beforePreflights); assert.equal(resumed.length, 1);
    };
    await assertRejected({ ticketWorktree: false });
    await assertRejected({ ticket: undefined });
    await assertRejected({ resume: "d-ffffff" });
    const evidencePath = join(getDeployPaths(initial.deploymentId!).deployDir, "ticket-worktree-selection.json");
    const bytes = readFileSync(evidencePath); const evidence = JSON.parse(bytes.toString()) as Record<string, unknown>;
    const context = queryDeploymentStatus(initial.deploymentId!)!.ticket_worktree_selection;
    assert.equal(context, bytes.toString());
    rmSync(evidencePath);
    await assertRejected(); await assertRejected({ ticketWorktree: false });
    for (const malformed of ["{", "null", "[]", "{}", JSON.stringify({ ...evidence, ticket: "PAP-999" })]) {
      writeFileSync(evidencePath, malformed); await assertRejected(); await assertRejected({ ticketWorktree: false });
    }
    writeFileSync(evidencePath, bytes);
    // The canonical registry is an independent immutable discriminator. Missing,
    // malformed or substituted context cannot be repaired from the sidecar.
    for (const metadata of [null, "{", "null", "{}", JSON.stringify({ ...evidence, worktreeRoot: canonical })]) {
      getDb().prepare("UPDATE deployments SET ticket_worktree_selection = ? WHERE deployment_id = ?").run(metadata, initial.deploymentId!);
      await assertRejected(); await assertRejected({ ticketWorktree: false });
    }
    getDb().prepare("UPDATE deployments SET ticket_worktree_selection = ? WHERE deployment_id = ?").run(context, initial.deploymentId!);
    for (const field of ["repoRoot", "repoKey", "ticket", "worktreeRoot", "gitDir", "gitCommonDir"]) {
      writeFileSync(evidencePath, JSON.stringify({ ...evidence, [field]: "/wrong" })); await assertRejected();
    }
    writeFileSync(evidencePath, bytes);
    writeFileSync(ticketPath, JSON.stringify({ ...ticket, linkedBranches: [{ ...ticket.linkedBranches[0], headSha: "0".repeat(40) }] })); await assertRejected();
    writeFileSync(ticketPath, JSON.stringify(ticket));
    const replacement = join(root, "replacement"); git(["worktree", "add", "--force", replacement, branch], canonical);
    leasePath = replacement; await assertRejected(); leasePath = selected;
    const raceAdapter = stubAdapter({ preflight: async () => { leaseId = "replacement"; }, onResume: (opts) => resumed.push(opts) });
    const race = await deployWithPi(resume, raceAdapter, undefined, { treehouse });
    assert.equal(race.status, "failed"); assert.match(race.reason ?? "", /changed after selection/); assert.equal(resumed.length, 1);
  });
});

test("PPA CWD-inferred linked worktrees preserve dirty state and carry dual-root evidence through foreground and background", async () => {
  await withPiEnv(async (root, gitState) => {
    const primary = join(root, "repo");
    const worktree = join(root, "linked-pap-195");
    execFileSync(REAL_GIT, ["worktree", "add", "-b", "feature/PAP-195-linked", worktree], { cwd: primary, stdio: "ignore" });
    writeFileSync(join(worktree, "README.md"), "# staged\n");
    execFileSync(REAL_GIT, ["add", "README.md"], { cwd: worktree, stdio: "ignore" });
    writeFileSync(join(worktree, "README.md"), "# staged\nunstaged\n");
    writeFileSync(join(worktree, "untracked.txt"), "preserve me\n");
    const nested = join(worktree, "nested");
    mkdirSync(nested);

    const beforeStatus = execFileSync(REAL_GIT, ["status", "--porcelain=v2", "--untracked-files=all", "-z"], { cwd: worktree });
    const beforeReadme = readFileSync(join(worktree, "README.md"));
    const beforeUntracked = readFileSync(join(worktree, "untracked.txt"));
    const observations: SpawnOpts[] = [];
    const adapter = stubAdapter({ onSpawn: (opts) => observations.push(opts), onResume: (opts) => observations.push(opts) });
    let resumeFrom = "";

    const launches = [
      { cwd: worktree, background: false },
      { cwd: nested, background: false },
      { cwd: nested, background: true },
    ];
    for (const [index, launch] of launches.entries()) {
      process.chdir(launch.cwd);
      const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-195", ...(launch.background ? { background: true } : {}) }, adapter);
      assert.equal(result.status, "success", result.reason);
      assert.equal(observations.length, index + 1, result.reason);
      if (index === 0) resumeFrom = result.deploymentId!;
      const opts = observations.at(-1)!;
      const plan = opts.executionPlan!;
      assert.equal(plan.repoRoot, primary);
      assert.equal(plan.worktreeRoot, worktree);
      assert.equal(plan.repositoryCwd, worktree);
      assert.equal(plan.repositoryKind, "linked");
      assert.equal(plan.memoryDocumentRoot, worktree);
      assert.equal(plan.environment.PA_REPO, worktree);
      assert.equal(plan.environment.PA_WORKTREE_ROOT, worktree);
      assert.equal(plan.environment.PA_REPO_ROOT, primary);
      assert.equal(opts.env.PA_REPO_ROOT, primary);
      assert.equal(plan.repositoryAdmission.slot, "implement");
      assert.equal(plan.repositoryAdmission.gitSnapshot?.dirty, true);
      assert.equal(opts.repositoryLease?.canonicalRepoRoot, primary);
      assert.equal(opts.repositoryLease?.worktreeRoot, worktree);
      assert.equal(opts.repositoryLease?.slot, "implement");
      const primer = readFileSync(opts.primerPath, "utf8");
      assert.match(primer, new RegExp(`^repo_root: ${escapeRegExp(primary)}$`, "m"));
      assert.match(primer, new RegExp(`^worktree_root: ${escapeRegExp(worktree)}$`, "m"));
      assert.match(primer, new RegExp(`^cwd: ${escapeRegExp(worktree)}$`, "m"));
      assert.match(primer, new RegExp(`^  PA_REPO: ${escapeRegExp(worktree)}$`, "m"));
      assert.match(primer, new RegExp(`^  PA_WORKTREE_ROOT: ${escapeRegExp(worktree)}$`, "m"));
      const started = getDeploymentEvents(result.deploymentId!).find((event) => event.event === "started");
      assert.deepEqual({ repo: started?.repo, repoRoot: started?.repo_root, worktreeRoot: started?.worktree_root, slot: started?.repository_slot }, { repo: worktree, repoRoot: primary, worktreeRoot: worktree, slot: "implement" });
      assert.equal(inspectRepositoryMutationLease(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktree, slot: "implement" }).state, "absent");
    }

    process.chdir(nested);
    const resumed = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-195", resume: resumeFrom }, adapter);
    assert.equal(resumed.status, "success", resumed.reason);
    assert.equal(observations.length, 4);
    assert.equal(observations.at(-1)?.executionPlan?.repoRoot, primary);
    assert.equal(observations.at(-1)?.executionPlan?.worktreeRoot, worktree);
    assert.equal(observations.at(-1)?.executionPlan?.repositoryCwd, worktree);

    assert.deepEqual(execFileSync(REAL_GIT, ["status", "--porcelain=v2", "--untracked-files=all", "-z"], { cwd: worktree }), beforeStatus);
    assert.deepEqual(readFileSync(join(worktree, "README.md")), beforeReadme);
    assert.deepEqual(readFileSync(join(worktree, "untracked.txt")), beforeUntracked);
    const lifecycleOperations = gitState.readOperations().filter((args) => /^(checkout|switch|branch|reset|clean|restore|stash)$/.test(args[0] ?? "") || (args[0] === "worktree" && args[1] !== "list"));
    assert.deepEqual(lifecycleOperations, []);
  });
});

test("one fresh linked-worktree launch keeps every Pi and Git execution CWD equal while canonical identity stays separate", async () => {
  await withPiEnv(async (root, gitState) => {
    const canonicalRoot = join(root, "repo");
    const worktreeRoot = join(root, "linked-pap-221-cross-layer");
    execFileSync(REAL_GIT, ["worktree", "add", "-b", "feature/PAP-221-cross-layer", worktreeRoot], { cwd: canonicalRoot, stdio: "ignore" });
    process.chdir(worktreeRoot);

    let spawnOptions: SpawnOpts | undefined;
    let processCwd = "";
    let toolCwd = "";
    let processGitTopLevel = "";
    let piContextCwd = "";
    let contextToolCwd = "";
    let altIRepository = "";
    let altIPath = "";
    let altGGitTopLevel = "";
    let altGStatePath = "";
    const adapter = new class extends PiAdapter {
      override spawn(opts: SpawnOpts): Promise<SpawnResult> {
        spawnOptions = opts;
        return super.spawn(opts);
      }
    }({
      cwd: join(root, "adapter-local-cwd-must-not-win"),
      versionProbe: () => "0.84.4",
      nativeRegistryProbe: () => undefined,
      runCommand: async (_args, options) => {
        const childEvidence = JSON.parse(execFileSync(process.execPath, [
          "--input-type=module",
          "--eval",
          [
            'import { execFileSync } from "node:child_process";',
            'const toolCwd = execFileSync(process.execPath, ["--input-type=module", "--eval", "process.stdout.write(process.cwd())"], { encoding: "utf8" });',
            'const gitTopLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();',
            "process.stdout.write(JSON.stringify({ processCwd: process.cwd(), toolCwd, gitTopLevel }));",
          ].join(" "),
        ], { cwd: options.cwd, env: options.env, encoding: "utf8" })) as { processCwd: string; toolCwd: string; gitTopLevel: string };
        processCwd = childEvidence.processCwd;
        toolCwd = childEvidence.toolCwd;
        processGitTopLevel = childEvidence.gitTopLevel;

        const piContext = { cwd: processCwd };
        piContextCwd = piContext.cwd;
        const initial = initialContextSnapshot(piContext, { env: options.env, now: () => 1 });
        const context = await collectContext(initial, piContext, {
          env: options.env,
          now: () => 2,
          gitLookup: async (cwd) => {
            contextToolCwd = cwd;
            return { available: true, branch: "feature/PAP-221-cross-layer", dirty: false };
          },
          deploymentLookup: async () => "running",
        });
        altIRepository = context.repository.identity;
        altIPath = context.repository.cwd;

        const gitContext = await collectGitContext(undefined, { cwd: piContext.cwd });
        assert.equal(gitContext.status, "ready");
        if (gitContext.status === "ready") {
          altGGitTopLevel = gitContext.snapshot.repositoryRoot;
          altGStatePath = gitContextStatePath(gitContext.snapshot.repositoryRoot);
        }
        return { status: 0, stdout: `${JSON.stringify({ type: "agent_end", stopReason: "stop" })}\n`, stderr: "" };
      },
    });

    const result = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-221" }, adapter);
    assert.equal(result.status, "success", result.reason);
    assert.ok(spawnOptions?.executionPlan);
    const plan = spawnOptions.executionPlan;
    const started = getDeploymentEvents(result.deploymentId!).find((event) => event.event === "started");
    const executionRoots = {
      selectedWorktreeRoot: plan.worktreeRoot,
      repositoryCwd: plan.repositoryCwd,
      environmentRepo: plan.environment.PA_REPO,
      environmentWorktreeRoot: plan.environment.PA_WORKTREE_ROOT,
      runtimeEnvironmentRepo: spawnOptions.env.PA_REPO,
      runtimeEnvironmentWorktreeRoot: spawnOptions.env.PA_WORKTREE_ROOT,
      processCwd,
      piContextCwd,
      toolCwd,
      contextToolCwd,
      processGitTopLevel,
      altGGitTopLevel,
      memoryRoot: plan.memoryDocumentRoot,
      registryRepo: started?.repo,
      registryWorktreeRoot: started?.worktree_root,
    };
    assert.deepEqual(new Set(Object.values(executionRoots)), new Set([worktreeRoot]));
    assert.ok(Object.values(executionRoots).every((value) => value === worktreeRoot));

    assert.equal(plan.repoRoot, canonicalRoot);
    assert.equal(plan.environment.PA_REPO_ROOT, canonicalRoot);
    assert.equal(spawnOptions.env.PA_REPO_ROOT, canonicalRoot);
    assert.equal(started?.repo_root, canonicalRoot);
    assert.equal(altIRepository, canonicalRoot);
    assert.equal(altIPath, worktreeRoot);
    assert.notEqual(canonicalRoot, worktreeRoot);
    assert.equal(altGStatePath, join(worktreeRoot, ".pi", "pa-git-context.json"));
    assert.notEqual(altGStatePath, join(canonicalRoot, ".pi", "pa-git-context.json"));
    assert.deepEqual(gitState.readOperations(), [["worktree", "list", "--porcelain", "-z"]]);
  });
});

test("ordinary requirements CWD inference keeps canonical and authenticated linked-worktree identities in separate domains", async () => {
  await withPiEnv(async (root) => {
    const primary = join(root, "repo");
    const worktree = join(root, "linked-review-auto");
    execFileSync(REAL_GIT, ["worktree", "add", "-b", "feature/PAP-222-review-auto", worktree], { cwd: primary, stdio: "ignore" });
    const nested = join(worktree, "nested");
    mkdirSync(nested);
    process.chdir(nested);

    const observations: SpawnOpts[] = [];
    const stderr: string[] = [];
    const code = await runCoreCommand(["deploy", "requirements", "--mode", "consult", "--ticket", "PAP-198"], {
      binaryName: "ppa",
      io: { stdout: () => {}, stderr: (line) => stderr.push(line) },
      hooks: createPiHooks(stubAdapter({ onSpawn: (opts) => observations.push(opts) })),
    });
    assert.equal(code, 0, stderr.join("\n"));
    assert.equal(observations.length, 1);
    const opts = observations[0]!;
    const plan = opts.executionPlan!;
    assert.equal(plan.repoRoot, primary);
    assert.equal(plan.worktreeRoot, worktree);
    assert.equal(plan.repositoryCwd, worktree);
    assert.equal(plan.memoryDocumentRoot, worktree);
    assert.equal(plan.environment.PA_REPO, worktree);
    assert.equal(plan.environment.PA_WORKTREE_ROOT, worktree);
    assert.equal(plan.environment.PA_REPO_ROOT, primary);
    assert.equal(opts.env.PA_REPO_ROOT, primary);
    const started = getDeploymentEvents(opts.deployId).find((event) => event.event === "started");
    assert.deepEqual(
      { repo: started?.repo, repoRoot: started?.repo_root, worktreeRoot: started?.worktree_root },
      { repo: worktree, repoRoot: primary, worktreeRoot: worktree },
    );
    const primer = readFileSync(opts.primerPath, "utf8");
    assert.match(primer, new RegExp(`^repo_root: ${escapeRegExp(primary)}$`, "m"));
    assert.match(primer, new RegExp(`^worktree_root: ${escapeRegExp(worktree)}$`, "m"));
    assert.match(primer, new RegExp(`^cwd: ${escapeRegExp(worktree)}$`, "m"));
    assert.match(primer, new RegExp(`^repo: ${escapeRegExp(worktree)}$`, "m"));
    assert.match(primer, new RegExp(`^  PA_REPO: ${escapeRegExp(worktree)}$`, "m"));
    assert.match(primer, /Canonical identity: registry repo_key=pa-platform maps to repo_root=/);
    assert.match(primer, /Runtime identity: PA_REPO, PA_WORKTREE_ROOT, runtime CWD, Git top-level, project\/memory root, and registry repo must equal authenticated worktree_root=/);
    assert.match(primer, /Distinct canonical and runtime roots are valid and must not be compared as the same path/);

    const untrustedPrimary = join(root, "untrusted-primary");
    const untrustedWorktree = join(root, "untrusted-worktree");
    initializeGitRepo(untrustedPrimary);
    execFileSync(REAL_GIT, ["worktree", "add", "-b", "feature/PAP-222-untrusted", untrustedWorktree], { cwd: untrustedPrimary, stdio: "ignore" });
    process.chdir(untrustedWorktree);
    let rejectedSpawns = 0;
    const untrustedStderr: string[] = [];
    assert.equal(await runCoreCommand(["deploy", "requirements", "--mode", "consult", "--ticket", "PAP-198"], {
      binaryName: "ppa",
      io: { stdout: () => {}, stderr: (line) => untrustedStderr.push(line) },
      hooks: createPiHooks(stubAdapter({ onSpawn: () => { rejectedSpawns += 1; } })),
    }), 1);
    assert.equal(rejectedSpawns, 0);
    assert.match(untrustedStderr.join("\n"), /does not have a unique registered primary repository|does not resolve to an exact configured repository root/i);

    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  pa-platform:\n    path: ${untrustedPrimary}\n    description: Mismatched canonical identity\n    prefix: PAP\n`);
    process.chdir(worktree);
    const canonicalMismatchStderr: string[] = [];
    assert.equal(await runCoreCommand(["deploy", "requirements", "--mode", "consult", "--ticket", "PAP-198"], {
      binaryName: "ppa",
      io: { stdout: () => {}, stderr: (line) => canonicalMismatchStderr.push(line) },
      hooks: createPiHooks(stubAdapter({ onSpawn: () => { rejectedSpawns += 1; } })),
    }), 1);
    assert.equal(rejectedSpawns, 0);
    assert.match(canonicalMismatchStderr.join("\n"), /does not have a unique registered primary repository/i);
  });
});

test("protected reviewer input fails closed on ordinary authorization exposure and renders one protected-only occurrence", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-protected-primer-"));
  const primerPath = join(root, "primer.md");
  const authorizationId = "review-auth:123e4567-e89b-42d3-a456-426614174000";
  const config: PiBackgroundConfig = {
    schemaVersion: 1,
    ownershipToken: "ownership-token",
    deploymentId: "d-protected-primer",
    team: "requirements",
    cwd: root,
    primerPath,
    logFile: join(root, "pi.log"),
    sessionId: "session-id",
    managed: true,
    skills: [],
  };
  const reviewerContext = {
    reviewDeploymentId: config.deploymentId,
    candidateHead: "a".repeat(40),
    prerequisiteStartedAt: "2026-09-29T09:35:57.263Z",
    executorStartedAt: "2026-09-29T09:36:00.000Z",
    authorizationId,
    ticketId: "PAP-223",
    branch: "feature/PAP-223-validation",
    featureSha: "a".repeat(40),
    matrixSource: "agent-teams/requirements/artifacts/pap-223.md",
    matrixAuthoritySha256: "b".repeat(64),
    matrixApprovalEvidence: "PAP-223 comment c-approved",
    validationResult: "passed" as const,
    validationLedgerPath: join(root, "validation-evidence", "ledger.json"),
    validationLedgerSha256: "c".repeat(64),
    validationEvidenceRoot: join(root, "validation-evidence"),
  };
  try {
    const ordinary = `${"x".repeat(635831)}\nordinary primer\nReview Authorization ID: ${authorizationId}\n`;
    writeFileSync(primerPath, ordinary);
    assert.throws(
      () => buildPiBackgroundArgs(config, reviewerContext),
      /ordinary primer still contains the one-use authorization/,
    );

    const required = "### Team instruction\n" + authorizationId;
    assert.throws(() => redactPiProtectedReviewPrimer(ordinary + required, authorizationId, required),
      /redaction conflicts with required team instructions/);
    const redacted = redactPiProtectedReviewPrimer(ordinary, authorizationId);
    writeFileSync(primerPath, redacted);
    const reviewerArgs = buildPiBackgroundArgs(config, reviewerContext);
    assert.equal(reviewerArgs.filter(arg => arg === "--no-extensions").length, 1);
    assert.equal(reviewerArgs.filter(arg => arg === "--no-skills").length, 1);
    const reviewerInput = consumePromptInChild(reviewerArgs, root);
    assert.equal(redacted.includes(authorizationId), false);
    assert.equal(reviewerInput.split(authorizationId).length - 1, 1);
    const protectedStart = reviewerInput.indexOf("<protected-review-metadata>");
    const protectedEnd = reviewerInput.indexOf("</protected-review-metadata>");
    const authorizationIndex = reviewerInput.indexOf(authorizationId);
    assert.ok(authorizationIndex > protectedStart && authorizationIndex < protectedEnd);
    assert.equal(reviewerInput.slice(0, protectedStart).includes(authorizationId), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("matrix-started journal is identity-bound, exactly once, durable before return, and fail-closed across crash recovery", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-matrix-start-"));
  const deploymentDirectory = join(root, "deployments", "d-matrix-start");
  mkdirSync(deploymentDirectory, { recursive: true, mode: 0o700 });
  const identity = {
    deploymentId: "d-matrix-start",
    authorizationId: "review-auth:123e4567-e89b-42d3-a456-426614174000",
    ticketId: "PAP-223",
    branch: "feature/PAP-223-structured-validation-executor",
    featureSha: "a".repeat(40),
    candidateHead: "a".repeat(40),
    matrixSource: "agent-teams/requirements/artifacts/pap-223.md",
    matrixAuthoritySha256: "b".repeat(64),
    matrixApprovalEvidence: "PAP-223 comment c-20260928124221490 by sinh names the exact Matrix Source and revised digest",
    repoKey: "pa-platform",
    repoRoot: "/canonical/pa-platform",
    worktreeRoot: "/authenticated/pa-platform",
  };
  try {
    const order: string[] = [];
    const event = writePiMatrixStartedEvent(
      { deploymentDirectory, event: identity },
      {
        now: () => new Date("2026-09-29T09:35:57.263Z"),
        afterWrite: () => order.push("write"),
        afterFileFsync: () => order.push("file-fsync"),
        afterParentFsync: () => order.push("parent-fsync"),
      },
    );
    assert.deepEqual(order, ["write", "file-fsync", "parent-fsync"]);
    assert.deepEqual(event, {
      schemaVersion: "pa-review-attempt-event/v1",
      type: "matrix-started",
      timestamp: "2026-09-29T09:35:57.263Z",
      ...identity,
    });
    const path = piMatrixAttemptStatePath(deploymentDirectory);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(readPiMatrixStartedEvent(path), event);
    assert.equal(readFileSync(path, "utf8").split("\n").filter(Boolean).length, 1);

    const reconciled = writePiMatrixStartedEvent(
      { deploymentDirectory, event: identity },
      { now: () => new Date("2026-09-29T10:00:00.000Z") },
    );
    assert.deepEqual(reconciled, event, "recovery preserves the one original identity-bound event");
    assert.equal(readFileSync(path, "utf8").split("\n").filter(Boolean).length, 1);
    assert.throws(
      () => writePiMatrixStartedEvent({ deploymentDirectory, event: { ...identity, featureSha: "c".repeat(40), candidateHead: "c".repeat(40) } }),
      /recovery identity does not match/,
    );

    const crashDirectory = join(root, "deployments", "d-crash-boundary");
    mkdirSync(crashDirectory, { recursive: true, mode: 0o700 });
    const crashIdentity = { ...identity, deploymentId: "d-crash-boundary" };
    assert.throws(
      () => writePiMatrixStartedEvent(
        { deploymentDirectory: crashDirectory, event: crashIdentity },
        { afterFileFsync: () => { throw new Error("simulated crash before parent fsync"); } },
      ),
      /simulated crash/,
    );
    const crashPath = piMatrixAttemptStatePath(crashDirectory);
    const crashBytes = readFileSync(crashPath);
    assert.throws(() => writePiMatrixStartedEvent({ deploymentDirectory: crashDirectory,
      event: { ...crashIdentity, candidateHead: "c".repeat(40), featureSha: "c".repeat(40) } }), /recovery identity/);
    assert.deepEqual(readFileSync(crashPath), crashBytes, "conflicting recovery never rewrites old journal");
    const recovered = writePiMatrixStartedEvent({ deploymentDirectory: crashDirectory, event: crashIdentity });
    assert.equal(recovered.deploymentId, "d-crash-boundary");
    assert.equal(readFileSync(piMatrixAttemptStatePath(crashDirectory), "utf8").split("\n").filter(Boolean).length, 1);

    for (const candidateHead of [undefined, "short", "A".repeat(40), "c".repeat(40)]) {
      const freshDirectory = join(root, `invalid-${candidateHead ?? "missing"}`);
      assert.throws(() => writePiMatrixStartedEvent({ deploymentDirectory: freshDirectory,
        event: { ...identity, candidateHead } as typeof identity }), /candidateHead|authority format/);
      assert.equal(existsSync(piMatrixAttemptStatePath(freshDirectory)), false, "invalid writer input publishes no event");
      const invalid: Record<string, unknown> = { ...event, candidateHead };
      if (candidateHead === undefined) delete invalid["candidateHead"];
      const bytes = Buffer.from(`${JSON.stringify(invalid)}\n`);
      writeFileSync(path, bytes);
      assert.throws(() => readPiMatrixStartedEvent(path), /schema|authority format/);
      assert.throws(() => writePiMatrixStartedEvent({ deploymentDirectory, event: identity }), /schema|authority format/);
      assert.deepEqual(readFileSync(path), bytes, "invalid historical evidence stays byte-identical");
    }
    writeFileSync(path, `${JSON.stringify(event)}\n`);
    assert.throws(() => writePiMatrixStartedEvent({ deploymentDirectory, event: identity }, {
      afterParentFsync: () => { writeFileSync(path, `${JSON.stringify({ ...event, candidateHead: "c".repeat(40), featureSha: "c".repeat(40) })}\n`); },
    }), /recovery readback/);
    writeFileSync(path, `${JSON.stringify(event)}\n{}\n`, { mode: 0o600 });
    assert.throws(() => writePiMatrixStartedEvent({ deploymentDirectory, event: identity }), /exactly one complete event/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("historical review downstream seam rejects candidate and boundary drift before commands", async (t) => {
  for (const scenario of ["missing lease", "duplicate lease", "canonical path", "ticket duplicate", "staged", "unstaged", "untracked", "active borrower",
    "missing reference", "malformed reference", "conflicting reference", "missing historical base", "conflicting historical base", "unapproved reference",
    "reference ancestry", "historical ancestry", "after-plan reference", "pre-launch reference", "after-plan lease", "pre-launch head", "matrix ticket", "matrix reference",
    "matrix journal missing candidate", "matrix journal malformed candidate", "matrix journal conflicting candidate", "matrix journal identity drift"] as const) {
    await t.test(scenario, async () => withPiEnv(async (root) => {
      installProtectedReviewToolFixture(root);
      const initialBase = git(["rev-parse", "HEAD"], join(root, "repo"));
      const fixture = prepareProtectedReview(root, "review-auth:923e4567-e89b-42d3-a456-426614174020", { historicalMaterializationBaseSha: initialBase });
      if (scenario === "reference ancestry" || scenario === "historical ancestry") {
        git(["commit", "--allow-empty", "-m", "develop-only reference"], join(root, "repo"));
        const later = git(["rev-parse", "HEAD"], join(root, "repo"));
        Object.assign(fixture, prepareProtectedReview(root, "review-auth:923e4567-e89b-42d3-a456-426614174020", {
          baseSha: scenario === "reference ancestry" ? later : fixture.featureSha,
          historicalMaterializationBaseSha: scenario === "historical ancestry" ? later : initialBase,
        }));
      }
      const matrixRuntime = scenario.startsWith("matrix ");
      const candidate = join(root, "candidate");
      const ticketPath = join(root, "tickets", "PAP-198.json");
      const leasePath = join(root, "treehouse-status.json");
      let changed = false;
      const mutate = () => {
        if (changed) return;
        changed = true;
        const leases = JSON.parse(readFileSync(leasePath, "utf8")) as Array<Record<string, unknown>>;
        if (scenario === "missing lease") writeFileSync(leasePath, "[]");
        if (scenario === "duplicate lease") writeFileSync(leasePath, JSON.stringify([...leases, { ...leases[0], path: join(root, "other"), lease_id: "other" }]));
        if (scenario === "canonical path") writeFileSync(leasePath, JSON.stringify([{ ...leases[0], path: join(root, "repo") }]));
        if (scenario === "after-plan lease") writeFileSync(leasePath, JSON.stringify([{ ...leases[0], lease_id: "changed" }]));
        if (scenario === "ticket duplicate" || scenario === "matrix ticket") {
          const ticket = JSON.parse(readFileSync(ticketPath, "utf8")) as { linkedBranches: Array<Record<string, unknown>> };
          if (scenario === "ticket duplicate") ticket.linkedBranches.push({ ...ticket.linkedBranches[0] });
          else ticket.linkedBranches[0]!["headSha"] = "b".repeat(40);
          writeFileSync(ticketPath, JSON.stringify(ticket));
        }
        const matrixPath = join(root, fixture.matrixSource);
        let artifact = readFileSync(matrixPath, "utf8");
        if (scenario === "missing reference") artifact = artifact.replace(/^> Approved Base SHA:.*\n/m, "");
        if (scenario === "malformed reference") artifact = artifact.replace(/^> Approved Base SHA:.*$/m, "> Approved Base SHA: short");
        if (["conflicting reference", "after-plan reference", "pre-launch reference", "matrix reference"].includes(scenario)) {
          artifact = artifact.replace(/^> Approved Base SHA:.*$/m, `> Approved Base SHA: ${initialBase}`);
        }
        if (scenario === "missing historical base") {
          artifact = artifact.replace(/^> Historical Materialization Base SHA:.*\n/m, "");
          const ticketPath = join(root, "tickets", "PAP-198.json");
          const raw = JSON.parse(readFileSync(ticketPath, "utf8")) as { linkedBranches: Array<{ baseSha: string }> };
          raw.linkedBranches[0]!.baseSha = "b".repeat(40);
          writeFileSync(ticketPath, JSON.stringify(raw));
        }
        if (scenario === "conflicting historical base") artifact = artifact.replace(/^> Historical Materialization Base SHA:.*$/m, `> Historical Materialization Base SHA: ${fixture.featureSha}`);
        if (artifact !== readFileSync(matrixPath, "utf8")) writeFileSync(matrixPath, artifact);
        if (scenario === "unapproved reference") {
          const ticket = JSON.parse(readFileSync(ticketPath, "utf8")); ticket.comments[0].author = "not-sinh";
          writeFileSync(ticketPath, JSON.stringify(ticket));
        }
        if (scenario === "active borrower") writeFileSync(repositoryMutationBorrowerPath(candidate), "unresolved borrower", { mode: 0o600 });
        if (scenario === "staged" || scenario === "unstaged" || scenario === "untracked") applyPreflightGitDrift(candidate, scenario);
        if (scenario === "pre-launch head") git(["commit", "--allow-empty", "-m", "external candidate drift"], candidate);
      };
      if (!scenario.startsWith("after-plan") && !scenario.startsWith("pre-launch") && !scenario.startsWith("matrix")) mutate();
      let statusReads = 0;
      let reviewerStarts = 0;
      let runtimeStarts = 0;
      let completion: Promise<void> | undefined;
      const operations: string[] = [];
      const treehouse = new TreehouseClient({ run: (args) => {
        assert.deepEqual(args, ["status", "--json"]);
        if (++statusReads === 3 && (scenario === "after-plan lease" || scenario === "after-plan reference")) mutate();
        return { status: 0, stdout: readFileSync(leasePath), stderr: Buffer.alloc(0) };
      } });
      const adapter = new PiAdapter({ cwd: join(root, "repo"), env: process.env,
        versionProbe: () => { if (scenario === "pre-launch head" || scenario === "pre-launch reference") mutate(); return "0.84.4"; }, nativeRegistryProbe: () => undefined,
        supervision: { launchBackgroundRunner: ((_runner, configPath) => {
          runtimeStarts++;
          assert.ok(matrixRuntime);
          const config = readPiBackgroundConfig(configPath);
          if (scenario.startsWith("matrix journal")) {
            const path = piMatrixAttemptStatePath(getDeployPaths(config.deploymentId).deployDir);
            const event = JSON.parse(readFileSync(path, "utf8"));
            if (scenario === "matrix journal missing candidate") delete event.candidateHead;
            if (scenario === "matrix journal malformed candidate") event.candidateHead = "A".repeat(40);
            if (scenario === "matrix journal conflicting candidate") event.candidateHead = "b".repeat(40);
            if (scenario === "matrix journal identity drift") { event.candidateHead = "b".repeat(40); event.featureSha = event.candidateHead; }
            writeFileSync(path, `${JSON.stringify(event)}\n`);
          }
          process.env["PA_REPO"] = config.cwd;
          process.env["PA_WORKTREE_ROOT"] = config.cwd;
          mutate();
          completion = runPiBackgroundRunner(config, { supervision: { spawnProcess: (() => {
            reviewerStarts++;
            throw new Error("rejected review must not start a reviewer");
          }) as never } });
          return new BackgroundDeploymentProcess(99_201) as never;
        }) as never },
      });
      const hooks = legacyDownstreamHooks(adapter, { treehouse, observeOperation: (operation) => operations.push(operation), observeReviewOperation: (operation) => operations.push(operation) });
      const result = await hooks.deploy!({ team: "requirements", mode: "review-auto", ticket: "PAP-198", repo: "pa-platform", background: true, objective: fixture.objective, timeout: 60 });
      if (completion) await completion;
      if (matrixRuntime) {
        assert.equal(runtimeStarts, 1, `matrix-boundary fixture must reach the runner: ${result.reason}`);
        assert.ok(completion, "matrix-boundary fixture must await runner completion");
        const ownership = JSON.parse(readFileSync(join(getDeployPaths(result.deploymentId!).deployDir, PI_SUPERVISOR_FILE), "utf8")) as { ready: boolean; state: string };
        assert.equal(ownership.ready, false, "matrix-boundary rejection never acknowledges readiness");
        assert.equal(ownership.state, "failed");
        assert.equal(queryDeploymentStatus(result.deploymentId!)?.status, "crashed");
      }
      assert.equal(result.status, "failed", result.reason);
      assert.ok((result.reason?.length ?? 0) <= 2000);
      assert.match(result.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.equal(runtimeStarts, matrixRuntime ? 1 : 0);
      assert.equal(reviewerStarts, 0);
      assert.equal(existsSync(fixture.markerPath), false, "zero matrix command starts");
      assert.equal(operations.some((operation) => ["checkout", "branch", "linked-branch-write", "project-file-write", "slot", "permit", "mutation-lease"].includes(operation)), false);
      assert.equal(git(["branch", "--show-current"], join(root, "repo")), "develop", "canonical branch was never selected for review");
    }));
  }
});

test("historical Pi downstream seam constructs validation before reviewer and rejects absent, reused, mismatched, duplicate authority", async () => {
  await withPiEnv(async (root) => {
    installProtectedReviewToolFixture(root);
    const repo = join(root, "candidate");
    let launches = 0;
    let reviewerStarts = 0;
    let runnerCompletion: Promise<void> | undefined;
    let capturedConfig: PiBackgroundConfig | undefined;
    let reviewerInput = "";
    let removeMatrixStartBeforeRunner = false;
    const launcher = new BackgroundDeploymentProcess(99_001);
    const adapter = new PiAdapter({
      cwd: repo,
      env: process.env,
      versionProbe: () => "0.84.4",
      nativeRegistryProbe: () => undefined,
      supervision: {
        launchBackgroundRunner: ((_runnerPath, configPath) => {
          launches += 1;
          const config = readPiBackgroundConfig(configPath);
          capturedConfig = config;
          assert.ok(config.validationHandoffPath);
          assert.doesNotMatch(readFileSync(configPath, "utf8"), /review-auth:/);
          const protectedLaunch = JSON.parse(readFileSync(config.validationHandoffPath!, "utf8")) as PiProtectedValidationLaunch;
          const review = protectedLaunch.review;
          assert.deepEqual((protectedLaunch.validationHandoff as { manifest: { environment: unknown } }).manifest.environment, {
            PA_REPO: repo, PA_TICKET_ID: "PAP-198", PA_FEATURE_SHA: review.featureSha, PA_MATRIX_SOURCE: review.matrixSource,
            PA_MATRIX_AUTHORITY_SHA256: review.matrixAuthoritySha256, PA_MATRIX_APPROVAL_EVIDENCE: review.matrixApprovalEvidence,
            CI: "1", HOME: "/home/sinh", LANG: "C.UTF-8", TZ: "UTC", PATH: process.env["PATH"],
          });
          if (removeMatrixStartBeforeRunner) {
            removeMatrixStartBeforeRunner = false;
            rmSync(piMatrixAttemptStatePath(getDeployPaths(config.deploymentId).deployDir));
          }
          const reviewer = new BackgroundDeploymentProcess(99_002);
          assert.equal(config.cwd, repo);
          assert.equal(config.worktreeRoot, repo);
          assert.equal(config.repoRoot, join(root, "repo"));
          const savedRepo = process.env["PA_REPO"];
          const savedWorktree = process.env["PA_WORKTREE_ROOT"];
          process.env["PA_REPO"] = repo;
          process.env["PA_WORKTREE_ROOT"] = repo;
          runnerCompletion = runPiBackgroundRunner(config, { supervision: {
            spawnProcess: ((_command: string, args: readonly string[]) => {
              reviewerInput = consumePromptInChild(args, getDeployPaths(config.deploymentId).deployDir);
              return reviewer as never;
            }) as never,
            onSpawn: () => {
              reviewerStarts += 1;
              const ledgerPath = join(getDeployPaths(config.deploymentId).deployDir, "validation-evidence", "ledger.json");
              assert.equal(readFileSync(join(repo, "validation-completed.txt"), "utf8"), "validation-complete");
              const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as Record<string, unknown>;
              assert.equal(ledger["result"], "passed");
              queueMicrotask(() => reviewer.emit("close", 0));
            },
          } }).finally(() => { restore("PA_REPO", savedRepo); restore("PA_WORKTREE_ROOT", savedWorktree); });
          return launcher as never;
        }) as never,
      },
    });
    const hooks = legacyDownstreamHooks(adapter);

    const absent = await hooks.deploy!({ team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true });
    assert.equal(absent.status, "failed");
    assert.match(absent.reason ?? "", /protected review authority fields are absent/);
    assert.equal(launches, 0);

    const authorization = "review-auth:123e4567-e89b-42d3-a456-426614174000";
    let fixture = prepareProtectedReview(root, authorization);
    const matrixParseFailures = [
      {
        name: "missing matrix",
        authorization: "review-auth:823e4567-e89b-42d3-a456-426614174020",
        mutate: (path: string) => rmSync(path),
        reason: /ENOENT|no such file/i,
      },
      {
        name: "malformed matrix encoding",
        authorization: "review-auth:823e4567-e89b-42d3-a456-426614174021",
        mutate: (path: string) => writeFileSync(path, Buffer.from([0xff, 0xfe, 0xfd])),
        reason: /valid raw UTF-8/,
      },
      {
        name: "duplicate matrix boundary",
        authorization: "review-auth:823e4567-e89b-42d3-a456-426614174022",
        mutate: (path: string) => writeFileSync(path, readFileSync(path, "utf8").replace("### Full Validation Matrix", "### Full Validation Matrix\n### Full Validation Matrix")),
        reason: /duplicate or ambiguous Full Validation Matrix headings/
      },
    ] as const;
    for (const failure of matrixParseFailures) {
      const invalidFixture = prepareProtectedReview(root, failure.authorization);
      const matrixPath = join(root, invalidFixture.matrixSource);
      failure.mutate(matrixPath);
      const rejected = await hooks.deploy!({
        team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
        objective: invalidFixture.objective, timeout: 60,
      });
      assert.equal(rejected.status, "failed", failure.name);
      assert.match(rejected.reason ?? "", failure.reason, failure.name);
      assert.ok(rejected.deploymentId, failure.name);
      assert.equal(existsSync(piMatrixAttemptStatePath(getDeployPaths(rejected.deploymentId!).deployDir)), false, `${failure.name} remains pre-matrix`);
      assert.equal(queryReviewAuthorizationClaims().length, 0, `${failure.name} creates no durable authorization claim`);
      assert.equal(launches, 0, `${failure.name} starts zero matrix executors`);
      assert.equal(reviewerStarts, 0, `${failure.name} starts zero reviewers`);
    }
    fixture = prepareProtectedReview(root, authorization);
    const protectedFields = ["Ticket", "Branch", "Feature SHA", "Matrix Source", "Matrix Authority SHA-256", "Matrix Approval Evidence", "Review Authorization ID"] as const;
    const authorityDrifts = [
      { name: "leading label space", mutate: (line: string) => ` ${line}` },
      { name: "leading value space", mutate: (line: string) => line.replace(": ", ":  ") },
      { name: "trailing value space", mutate: (line: string) => `${line} ` },
      { name: "carriage return", mutate: (line: string) => `${line}\r` },
      { name: "unicode whitespace", mutate: (line: string) => `${line}\u00a0` },
      { name: "malformed delimiter", mutate: (line: string) => line.replace(": ", ":") },
    ];
    for (const field of protectedFields) {
      for (const drift of authorityDrifts) {
        const alteredObjective = fixture.objective.split("\n").map((line) => line.startsWith(`${field}: `) ? drift.mutate(line) : line).join("\n");
        const rejected = await hooks.deploy!({
          team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
          objective: alteredObjective, timeout: 60,
        });
        assert.equal(rejected.status, "failed", `${field}: ${drift.name}`);
        assert.match(rejected.reason ?? "", /review objective|authority fields are absent/, `${field}: ${drift.name}`);
        assert.equal(launches, 0, `${field}: ${drift.name} started zero matrix commands`);
        assert.equal(reviewerStarts, 0, `${field}: ${drift.name} started zero reviewers`);
        assert.equal(existsSync(fixture.markerPath), false, `${field}: ${drift.name} did not run command 1`);
      }
    }
    const duplicateLabel = await hooks.deploy!({
      team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: `${fixture.objective}\nMatrix Approval Evidence: ${fixture.matrixApprovalEvidence}`, timeout: 60,
    });
    assert.equal(duplicateLabel.status, "failed");
    assert.match(duplicateLabel.reason ?? "", /malformed, duplicated/);
    assert.equal(launches, 0, "duplicate authority label started zero matrix commands");
    assert.equal(reviewerStarts, 0, "duplicate authority label started zero reviewers");

    for (const [name, alteredEvidence, alteredAuthorization] of [
      ["punctuation drift", `${fixture.matrixApprovalEvidence}.`, "review-auth:123e4567-e89b-42d3-a456-426614174001"],
      ["surrounding text drift", `Approved evidence: ${fixture.matrixApprovalEvidence}`, "review-auth:123e4567-e89b-42d3-a456-426614174002"],
    ] as const) {
      const rejected = await hooks.deploy!({
        team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
        objective: fixture.objective
          .replace(fixture.matrixApprovalEvidence, alteredEvidence)
          .replace(authorization, alteredAuthorization),
        timeout: 60,
      });
      assert.equal(rejected.status, "failed", name);
      assert.match(rejected.reason ?? "", /approved matrix header\/digest and durable approval do not agree/, name);
      assert.equal(launches, 0, `${name} started zero matrix commands`);
      assert.equal(reviewerStarts, 0, `${name} started zero reviewers`);
      assert.equal(existsSync(fixture.markerPath), false, `${name} did not run command 1`);
    }

    writeFileSync(join(repo, "dirty-review-state.txt"), "dirty\n");
    const dirty = await hooks.deploy!({
      team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: fixture.objective.replace(authorization, "review-auth:123e4567-e89b-42d3-a456-426614174003"),
      timeout: 60,
    });
    assert.equal(dirty.status, "failed");
    assert.match(dirty.reason ?? "", /complete zero-record porcelain-v2 snapshot/);
    assert.ok(dirty.deploymentId);
    const dirtyMatrixStartPath = piMatrixAttemptStatePath(getDeployPaths(dirty.deploymentId!).deployDir);
    assert.equal(existsSync(dirtyMatrixStartPath), false, "candidate rejection precedes protected matrix construction");
    assert.equal(queryReviewAuthorizationClaims().length, 0, "prerequisite 1 failure occurs before authorization claim");
    assert.equal(launches, 0, "dirty prerequisite started zero matrix commands");
    assert.equal(reviewerStarts, 0, "dirty prerequisite started zero reviewers");
    rmSync(join(repo, "dirty-review-state.txt"));

    const prerequisiteFailures: Array<{ name: string; authorization: string; options: ProtectedReviewFixtureOptions; reason: RegExp }> = [
      { name: "canonical repository", authorization: "review-auth:123e4567-e89b-42d3-a456-426614174004", options: { canonicalRepoKey: "wrong-repository" }, reason: /canonical repository/ },
      { name: "base ancestry", authorization: "review-auth:123e4567-e89b-42d3-a456-426614174005", options: { baseSha: "b".repeat(40) }, reason: /base must be a commit ancestor/ },
      { name: "tool version", authorization: "review-auth:123e4567-e89b-42d3-a456-426614174006", options: { nodeVersion: "v0.0.0" }, reason: /tool versions/ },
      { name: "dependency version", authorization: "review-auth:123e4567-e89b-42d3-a456-426614174007", options: { expectedDependencyVersion: "0.0.0" }, reason: /installed dependency/ },
      {
        name: "complete environment",
        authorization: "review-auth:123e4567-e89b-42d3-a456-426614174008",
        options: { environmentSection: APPROVED_MATRIX_ENVIRONMENT_SECTION.replace(", and `TZ=UTC`", "") },
        reason: /required environment value/,
      },
      {
        name: "duplicate bare and assigned environment representations",
        authorization: "review-auth:123e4567-e89b-42d3-a456-426614174009",
        options: { environmentSection: `${APPROVED_MATRIX_ENVIRONMENT_SECTION}\n- \`CI\` is duplicated.` },
        reason: /required environment value exactly once|static approved environment values require exact assignments/,
      },
      {
        name: "environment name prefix collision",
        authorization: "review-auth:123e4567-e89b-42d3-a456-426614174010",
        options: { environmentSection: APPROVED_MATRIX_ENVIRONMENT_SECTION.replace("`PA_REPO`", "`PA_REPOSITORY=/tmp`") },
        reason: /non-approved extra command environment/,
      },
      {
        name: "empty environment assignment",
        authorization: "review-auth:123e4567-e89b-42d3-a456-426614174011",
        options: { environmentSection: APPROVED_MATRIX_ENVIRONMENT_SECTION.replace("`HOME=/home/sinh`", "`HOME=`") },
        reason: /malformed or empty assignment/,
      },
      {
        name: "non-approved extra environment",
        authorization: "review-auth:123e4567-e89b-42d3-a456-426614174012",
        options: { environmentSection: `${APPROVED_MATRIX_ENVIRONMENT_SECTION}\n- \`NODE_ENV=test\` is not approved.` },
        reason: /non-approved extra command environment/,
      },
      {
        name: "unbalanced environment span",
        authorization: "review-auth:123e4567-e89b-42d3-a456-426614174013",
        options: { environmentSection: APPROVED_MATRIX_ENVIRONMENT_SECTION.replace("`PATH`", "`PATH") },
        reason: /malformed backtick code spans/,
      },
      ...[ ["CI=1", "CI=true"], ["HOME=/home/sinh", "HOME=/tmp"], ["LANG=C.UTF-8", "LANG=en_US"], ["TZ=UTC", "TZ=local"],
        ["PA_TICKET_ID=PAP-223", "PA_TICKET_ID=PAP-999"], ["PA_MATRIX_SOURCE=agent-teams/requirements/artifacts/2026-09-23-pap-223-structured-validation-executor.md", "PA_MATRIX_SOURCE=agent-teams/requirements/artifacts/other.md"] ].map(([from, to], index) => ({
        name: `conflicting assignment ${from}`, authorization: `review-auth:123e4567-e89b-42d3-a456-4266141740${String(30 + index).padStart(2, "0")}`,
        options: { environmentSection: APPROVED_MATRIX_ENVIRONMENT_SECTION.replace(from!, to!) }, reason: /assignment value conflicts/,
      })),
      {
        name: "empty environment span",
        authorization: "review-auth:123e4567-e89b-42d3-a456-426614174014",
        options: { environmentSection: APPROVED_MATRIX_ENVIRONMENT_SECTION.replace("`PATH`", "``") },
        reason: /malformed or empty assignment/,
      },
    ];
    for (const failure of prerequisiteFailures) {
      const invalidFixture = prepareProtectedReview(root, failure.authorization, failure.options);
      const rejected = await hooks.deploy!({
        team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
        objective: invalidFixture.objective,
        timeout: 60,
      });
      assert.equal(rejected.status, "failed", failure.name);
      assert.match(rejected.reason ?? "", failure.reason, failure.name);
      assert.equal(launches, 0, `${failure.name} prerequisite started zero matrix commands`);
      assert.equal(reviewerStarts, 0, `${failure.name} prerequisite started zero reviewers`);
      assert.equal(queryReviewAuthorizationClaims().length, 0, `${failure.name} failed before authorization claim`);
      assert.equal(existsSync(fixture.markerPath), false, `${failure.name} did not run command 1`);
    }

    const crashBoundaryAuthorization = "review-auth:723e4567-e89b-42d3-a456-426614174006";
    const crashBoundaryFixture = prepareProtectedReview(root, crashBoundaryAuthorization);
    removeMatrixStartBeforeRunner = true;
    const crashBoundary = await hooks.deploy!({
      team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: crashBoundaryFixture.objective, timeout: 60,
    });
    assert.equal(crashBoundary.status, "failed");
    assert.match(crashBoundary.reason ?? "", /matrix-started|review-attempt-state/);
    assert.ok(runnerCompletion);
    await runnerCompletion;
    assert.equal(existsSync(crashBoundaryFixture.markerPath), false, "crash after launch admission starts zero matrix commands");
    assert.equal(reviewerStarts, 0, "crash after launch admission starts zero reviewers");

    const historicalBase = git(["rev-parse", "HEAD"], join(root, "repo"));
    const approvedReference = git(["rev-parse", "HEAD"], repo);
    git(["commit", "--allow-empty", "-m", "latest implementation candidate"], repo);
    fixture = prepareProtectedReview(root, authorization, { baseSha: approvedReference, historicalMaterializationBaseSha: historicalBase, layout: "plain-inline" });
    markParentRunning("d-112233");
    const parent = acquireRepositoryMutationLease({ canonicalRepoKey: "pa-platform", canonicalRepoRoot: join(root, "repo"), worktreeRoot: repo,
      expectedGitDir: git(["rev-parse", "--path-format=absolute", "--git-dir"], repo),
      expectedGitCommonDir: git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo),
      deploymentId: "d-112233", deploymentDirectory: root, runtime: "pi", team: "builder", mode: "orchestrator", launchMode: "background",
      ticket: "PAP-198" });
    assert.equal(parent.status, "acquired");
    const parentBytes = readFileSync(repositoryMutationLeasePath(repo));
    adapter.installHooks = (_directory, config) => {
      const plan = config.executionPlan!;
      assert.equal(Object.isFrozen(plan), true);
      assert.equal(plan.repositoryCwd, repo);
      assert.equal(plan.memoryDocumentRoot, repo);
      assert.equal(plan.environment.PA_REPO, repo);
      assert.equal(plan.environment.PA_WORKTREE_ROOT, repo);
      assert.equal(plan.environment.PA_REPO_ROOT, join(root, "repo"));
      assert.equal(plan.reviewCheckout?.featureSha, fixture.featureSha);
      assert.equal(plan.reviewCheckout?.baseSha, historicalBase);
      assert.equal(plan.reviewCheckout?.approvedReference?.sha, approvedReference);
      assert.notEqual(plan.reviewCheckout?.approvedReference?.sha, fixture.featureSha);
      assert.notEqual(plan.reviewCheckout?.baseSha, plan.reviewCheckout?.approvedReference?.sha);
      assert.equal(plan.treehouse, undefined);
      assert.equal(plan.repositoryAdmission.ownershipIntent, "none");
      assert.doesNotMatch(JSON.stringify(plan), /reservationToken/);
      const implement = acquireRepositoryMutationLease({ canonicalRepoKey: "pa-platform", canonicalRepoRoot: join(root, "repo"), worktreeRoot: repo,
        deploymentId: "d-223344", deploymentDirectory: root, runtime: "pi", team: "builder", mode: "implement", launchMode: "background",
        ticket: "PAP-198" });
      assert.equal(implement.status, "rejected", "production reservation blocks new implement admission");
    };
    const deployed = await hooks.deploy!({
      team: "requirements",
      mode: "review-auto",
      ticket: "PAP-198",
      background: true,
      objective: fixture.objective,
      timeout: 60,
    });
    assert.equal(deployed.status, "pending", deployed.reason);
    assert.equal(launches, 2);
    assert.ok(runnerCompletion);
    await runnerCompletion;
    assert.equal(reviewerStarts, 1);
    assert.ok(capturedConfig);
    const deployDir = getDeployPaths(deployed.deploymentId!).deployDir;
    const persistedPrimer = readFileSync(join(deployDir, "primer.md"), "utf8");
    assert.equal(persistedPrimer.includes(authorization), false, "ordinary persisted primer excludes the one-use authorization");
    assert.equal(reviewerInput.split(authorization).length - 1, 1, "final reviewer input contains the authorization exactly once");
    const protectedStart = reviewerInput.indexOf("<protected-review-metadata>");
    const protectedEnd = reviewerInput.indexOf("</protected-review-metadata>");
    const authorizationIndex = reviewerInput.indexOf(authorization);
    assert.ok(protectedStart >= 0 && protectedEnd > protectedStart);
    assert.ok(authorizationIndex > protectedStart && authorizationIndex < protectedEnd, "authorization is delivered only inside protected metadata");
    assert.equal(reviewerInput.slice(0, protectedStart).includes(authorization), false);
    assert.equal(getDeploymentEvents(deployed.deploymentId!).find((event) => event.event === "started")?.objective, fixture.objective, "durable registry retains exact protected authority");
    const matrixStart = readPiMatrixStartedEvent(piMatrixAttemptStatePath(deployDir));
    const durableClaim = queryReviewAuthorizationClaims().find((claim) => claim.authorizationId === authorization);
    assert.equal(matrixStart.deploymentId, deployed.deploymentId);
    assert.equal(matrixStart.authorizationId, authorization);
    assert.equal(matrixStart.candidateHead, fixture.featureSha);
    assert.equal(matrixStart.candidateHead, git(["rev-parse", "HEAD"], repo));
    assert.equal(matrixStart.candidateHead, git(["rev-parse", `refs/heads/${fixture.branch}`], repo));
    assert.ok(durableClaim);
    assert.ok(matrixStart.timestamp <= durableClaim.claimedAt, "durable matrix-start precedes authorization claim");
    assert.equal(readFileSync(piMatrixAttemptStatePath(deployDir), "utf8").split("\n").filter(Boolean).length, 1);
    const ledgerBody = readFileSync(join(deployDir, "validation-evidence", "ledger.json"), "utf8");
    assert.doesNotMatch(ledgerBody, /review-auth:/);
    const executorStartedAt = JSON.parse(ledgerBody).startedAt;
    assert.ok(matrixStart.timestamp < executorStartedAt, "journal prerequisite start is an earlier boundary than executor start");
    assert.ok(reviewerInput.includes(`candidate_head: ${fixture.featureSha}`));
    assert.ok(reviewerInput.includes(`prerequisite_started_at: ${matrixStart.timestamp}`));
    assert.ok(reviewerInput.includes(`executor_started_at: ${executorStartedAt}`));
    assert.ok(reviewerInput.includes(`historical_materialization_base_sha: ${historicalBase}`));
    assert.ok(reviewerInput.includes(`approved_reference_sha: ${approvedReference}`));
    assert.doesNotMatch(JSON.stringify(readActivityEvents(getDeployPaths(deployed.deploymentId!).activityLogPath)), /review-auth:/);
    const status = queryDeploymentStatus(deployed.deploymentId!)!;
    assert.equal(status.status, "success");
    assert.equal(status.repo, repo);
    assert.equal(status.repo_root, join(root, "repo"));
    assert.equal(status.review_checkout?.worktreeRoot, repo);
    assert.equal(status.review_checkout?.featureSha, fixture.featureSha);
    assert.equal(status.review_checkout?.baseSha, historicalBase);
    assert.equal(status.review_checkout?.approvedReference?.sha, approvedReference);
    assert.equal(status.repository_permit, undefined);
    assert.equal(status.builder_authority, undefined);
    assert.deepEqual(readFileSync(repositoryMutationLeasePath(repo)), parentBytes, "matching idle parent custody is byte-stable after review");
    const api = createAgentApiApp().app;
    const apiResponse = await api.request(`/api/deploy/status/${deployed.deploymentId}`);
    assert.equal(apiResponse.status, 200);
    const apiBody = await apiResponse.json() as { status: { review_checkout?: unknown } };
    assert.deepEqual(apiBody.status.review_checkout, status.review_checkout);
    assert.match(reviewerInput, new RegExp(`worktree_root: ${escapeRegExp(repo)}`));
    assert.equal(existsSync(repositoryReviewReservationPath(repo)), false);
    const finalEvidence = JSON.parse(readFileSync(join(deployDir, "review-final-evidence.json"), "utf8")) as RepositoryReviewFinalEvidence;
    assert.equal(finalEvidence.leaseDisposition, "retained");
    assert.equal(finalEvidence.finalGitSnapshot.statusPorcelainV2Base64, "");
    assert.equal(finalEvidence.checkout.featureSha, fixture.featureSha);
    assert.equal(getDeploymentEvents(deployed.deploymentId!).find((event) => event.event === "completed")?.review_checkout?.worktreeRoot, repo);

    const replay = await hooks.deploy!({
      team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: fixture.objective, timeout: 60,
    });
    assert.equal(replay.status, "failed");
    assert.match(replay.reason ?? "", /already has a durable registry consumer/);
    assert.ok(replay.deploymentId);
    assert.equal(readPiMatrixStartedEvent(piMatrixAttemptStatePath(getDeployPaths(replay.deploymentId!).deployDir)).authorizationId, authorization);
    assert.equal(launches, 2);
    assert.equal(reviewerStarts, 1);

    const mismatched = await hooks.deploy!({
      team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: fixture.objective
        .replace(fixture.featureSha, "b".repeat(40))
        .replace(authorization, "review-auth:223e4567-e89b-42d3-a456-426614174001"),
      timeout: 60,
    });
    assert.equal(mismatched.status, "failed");
    assert.match(mismatched.reason ?? "", /materialized exact branch, immutable base, and HEAD/);
    assert.equal(launches, 2);

    const duplicateAuthorization = "review-auth:323e4567-e89b-42d3-a456-426614174002";
    const contenderAuthorization = "review-auth:423e4567-e89b-42d3-a456-426614174003";
    const duplicateObjective = fixture.objective.replace(authorization, duplicateAuthorization);
    const contenderObjective = fixture.objective.replace(authorization, contenderAuthorization);
    appendRegistryEvent({
      deployment_id: "d-active-review",
      team: "requirements",
      mode: "review-auto",
      event: "started",
      timestamp: new Date().toISOString(),
      runtime: "pi",
      binary: "ppa",
      ticket_id: "PAP-198",
      objective: contenderObjective,
      repo,
      repo_root: repo,
      worktree_root: repo,
    });
    claimReviewAuthorization({
      deploymentId: "d-active-review",
      authorizationId: contenderAuthorization,
      ticketId: "PAP-198",
      branch: fixture.branch,
      featureSha: fixture.featureSha,
      matrixSource: fixture.matrixSource,
      matrixAuthoritySha256: fixture.matrixAuthoritySha256,
      matrixApprovalEvidence: fixture.matrixApprovalEvidence,
      objective: contenderObjective,
    });
    const duplicate = await hooks.deploy!({
      team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: duplicateObjective, timeout: 60,
    });
    assert.equal(duplicate.status, "failed");
    assert.match(duplicate.reason ?? "", /another durable active review claim/);
    assert.equal(launches, 2);
    assert.equal(reviewerStarts, 1);
  });
});

test("historical review downstream contenders persist one authorization consumer and start one executor", async () => {
  await withPiEnv(async (root) => {
    installProtectedReviewToolFixture(root);
    const repo = join(root, "repo");
    const authorization = "review-auth:523e4567-e89b-42d3-a456-426614174004";
    const differentAuthorization = "review-auth:623e4567-e89b-42d3-a456-426614174005";
    const fixture = prepareProtectedReview(root, authorization, { omitHistoricalHeader: true });
    let releasePreflight!: () => void;
    let markPreflightEntered!: () => void;
    const preflightGate = new Promise<void>((resolveGate) => { releasePreflight = resolveGate; });
    const preflightEntered = new Promise<void>((resolveEntered) => { markPreflightEntered = resolveEntered; });
    let executorStarts = 0;
    let reviewerStarts = 0;
    let runnerCompletion: Promise<void> | undefined;
    const adapter = new PiAdapter({
      cwd: repo,
      env: process.env,
      versionProbe: async () => {
        markPreflightEntered();
        await preflightGate;
        return "0.84.4";
      },
      nativeRegistryProbe: () => undefined,
      supervision: {
        launchBackgroundRunner: ((_runnerPath, configPath) => {
          executorStarts += 1;
          const config = readPiBackgroundConfig(configPath);
          const launcher = new BackgroundDeploymentProcess(99_101);
          const reviewer = new BackgroundDeploymentProcess(99_102);
          process.env["PA_REPO"] = config.cwd;
          process.env["PA_WORKTREE_ROOT"] = config.cwd;
          runnerCompletion = runPiBackgroundRunner(config, { supervision: {
            spawnProcess: (() => reviewer as never) as never,
            onSpawn: () => {
              reviewerStarts += 1;
              queueMicrotask(() => reviewer.emit("close", 0));
            },
          } });
          return launcher as never;
        }) as never,
      },
    });
    const hooks = legacyDownstreamHooks(adapter);
    const firstPromise = hooks.deploy!({
      team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: fixture.objective, timeout: 60,
    });
    await Promise.race([
      preflightEntered,
      firstPromise.then((result) => assert.fail(`winner rejected before the preflight barrier: ${result.reason}`)),
    ]);

    const sameAuthorizationLoser = await hooks.deploy!({
      team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: fixture.objective, timeout: 60,
    });
    assert.equal(sameAuthorizationLoser.status, "failed");
    assert.match(sameAuthorizationLoser.reason ?? "", /reservation admission failed/);
    assert.equal(executorStarts, 0, "same-authorization loser starts zero executors while the winner is barrier-held");
    assert.equal(reviewerStarts, 0, "same-authorization loser starts zero reviewers while the winner is barrier-held");
    assert.equal(existsSync(fixture.markerPath), false, "same-authorization loser starts zero matrix commands");

    const differentAuthorizationLoser = await hooks.deploy!({
      team: "requirements", mode: "review-auto", ticket: "PAP-198", background: true,
      objective: fixture.objective.replace(authorization, differentAuthorization), timeout: 60,
    });
    assert.equal(differentAuthorizationLoser.status, "failed");
    assert.match(differentAuthorizationLoser.reason ?? "", /reservation admission failed/);
    assert.equal(executorStarts, 0, "different-authorization duplicate lineage starts zero executors");
    assert.equal(reviewerStarts, 0, "different-authorization duplicate lineage starts zero reviewers");

    const claims = queryReviewAuthorizationClaims();
    assert.equal(claims.length, 1, "exactly one contender persists a registry authorization consumer");
    assert.equal(claims[0]?.authorizationId, authorization);
    assert.equal(claims[0]?.active, true);

    releasePreflight();
    const winner = await firstPromise;
    assert.equal(winner.status, "pending", winner.reason);
    assert.equal(executorStarts, 1);
    assert.ok(runnerCompletion);
    await runnerCompletion;
    assert.equal(reviewerStarts, 1);
    assert.equal(readFileSync(fixture.markerPath, "utf8"), "validation-complete");
    assert.equal(queryReviewAuthorizationClaims().length, 1);
    assert.equal(queryReviewAuthorizationClaims()[0]?.active, false);
  });
});

test("PPA linked-worktree local-remote commit and push stay on the preselected execution branch", async () => {
  await withPiEnv(async (root) => {
    const primary = join(root, "repo");
    const remote = join(root, "remote.git");
    const worktree = join(root, "git-workflow");
    const branch = "feature/PAP-195-local-remote";
    execFileSync(REAL_GIT, ["init", "--bare", remote], { stdio: "ignore" });
    execFileSync(REAL_GIT, ["remote", "add", "origin", remote], { cwd: primary, stdio: "ignore" });
    execFileSync(REAL_GIT, ["worktree", "add", "-b", branch, worktree], { cwd: primary, stdio: "ignore" });
    process.chdir(worktree);

    let runtimeCwd = "";
    const adapter = stubAdapter({
      onSpawn: (opts) => {
        runtimeCwd = opts.executionPlan?.repositoryCwd ?? "";
        writeFileSync(join(runtimeCwd, "agent-authored.txt"), "committed from linked worktree\n");
        execFileSync(REAL_GIT, ["add", "agent-authored.txt"], { cwd: runtimeCwd, stdio: "ignore" });
        execFileSync(REAL_GIT, ["commit", "-m", "test linked-worktree workflow"], { cwd: runtimeCwd, stdio: "ignore" });
        execFileSync(REAL_GIT, ["push", "--set-upstream", "origin", branch], { cwd: runtimeCwd, stdio: "ignore" });
      },
    });
    const result = await deployWithPi({ team: "builder", mode: "implement", objective: "Exercise the existing Git workflow", foreground: true }, adapter);

    assert.equal(result.status, "success");
    assert.equal(runtimeCwd, worktree);
    assert.equal(execFileSync(REAL_GIT, ["branch", "--show-current"], { cwd: worktree, encoding: "utf8" }).trim(), branch);
    const localHead = execFileSync(REAL_GIT, ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
    assert.equal(execFileSync(REAL_GIT, ["--git-dir", remote, "rev-parse", `refs/heads/${branch}`], { encoding: "utf8" }).trim(), localHead);
    assert.equal(execFileSync(REAL_GIT, ["branch", "--show-current"], { cwd: primary, encoding: "utf8" }).trim(), "develop");
    assert.equal(existsSync(join(primary, "agent-authored.txt")), false);
  });
});

test("PPA linked-worktree deployments enforce one source/check owner without blocking sibling worktrees", async () => {
  await withPiEnv(async (root) => {
    const primary = join(root, "repo");
    const worktreeA = join(root, "linked-slot-a");
    const worktreeB = join(root, "linked-slot-b");
    execFileSync(REAL_GIT, ["worktree", "add", "-b", "feature/PAP-195-slot-a", worktreeA], { cwd: primary, stdio: "ignore" });
    execFileSync(REAL_GIT, ["worktree", "add", "-b", "feature/PAP-195-slot-b", worktreeB], { cwd: primary, stdio: "ignore" });

    const releases: Array<() => void> = [];
    let preflights = 0;
    let spawns = 0;
    const heldAdapter = () => stubAdapter({
      preflight: async () => { preflights += 1; },
      onSpawn: () => { spawns += 1; },
      result: (sessionId) => new Promise<SpawnResult>((resolveResult) => {
        releases.push(() => resolveResult({ sessionId, exitCode: 0, metadata: { sessionId } }));
      }),
    });
    const start = (worktree: string, mode: string) => {
      process.chdir(worktree);
      return deployWithPi({ team: "builder", mode, ticket: "PAP-195" }, heldAdapter());
    };

    const active = [start(worktreeA, "orchestrator"), start(worktreeB, "orchestrator")];
    const until = Date.now() + 10_000;
    while (spawns < 2 && Date.now() < until) await nextTick();
    assert.equal(spawns, 2, "both independent worktrees must reach the held runtime");
    assert.equal(inspectRepositoryMutationLease(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktreeA, slot: "orchestrator" }).state, "live");
    assert.equal(inspectRepositoryMutationLease(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktreeA, slot: "implement" }).state, "absent");
    assert.equal(inspectRepositoryMutationLease(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktreeB, slot: "orchestrator" }).state, "live");
    assert.equal(inspectRepositoryMutationLease(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktreeB, slot: "implement" }).state, "absent");

    process.chdir(worktreeA);
    const duplicateOrchestrator = await deployWithPi({ team: "builder", mode: "orchestrator", ticket: "PAP-195" }, stubAdapter({ preflight: async () => { preflights += 1; }, onSpawn: () => { spawns += 1; } }));
    const duplicateImplement = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-195" }, stubAdapter({ preflight: async () => { preflights += 1; }, onSpawn: () => { spawns += 1; } }));
    assert.equal(duplicateOrchestrator.status, "failed");
    assert.equal(duplicateImplement.status, "failed");
    for (const result of [duplicateOrchestrator, duplicateImplement]) {
      assert.match(result.reason ?? "", /Condition:.*Source:.*Reason:.*Correction:.*Resume Action:/s);
      assert.ok((result.reason ?? "").length <= 2000);
      assert.equal((result.reason ?? "").includes(worktreeA), false);
    }
    assert.equal(preflights, 2, "occupied slots must reject before Pi/native-host preflight processes");
    assert.equal(spawns, 2, "occupied slots must reject before adapter spawn");

    for (const release of releases) release();
    await Promise.all(active);
    for (const worktree of [worktreeA, worktreeB]) {
      for (const slot of ["orchestrator", "implement"] as const) {
        assert.equal(inspectRepositoryMutationLease(primary, { getProcessFingerprint: readProcessFingerprint, worktreeRoot: worktree, slot }).state, "absent");
      }
    }
  });
});

test("PPA key and exact-path builder requests consume one canonical builder-exclusive admission plan", async () => {
  await withPiEnv(async (root, gitState) => {
    const repo = join(root, "repo");
    const observations: Array<{ plan: NonNullable<SpawnOpts["executionPlan"]>; primer: string; repositoryLease?: SpawnOpts["repositoryLease"]; registryRepo?: string; runtimeCwd?: string }> = [];
    for (const requestedRepo of ["pa-platform", repo]) {
      let captured: SpawnOpts | undefined;
      let runtimeCwd: string | undefined;
      const adapter = new class extends PiAdapter {
        override spawn(opts: SpawnOpts): Promise<SpawnResult> {
          captured = opts;
          return super.spawn(opts);
        }
      }({
        cwd: join(root, "adapter-local-cwd-must-not-win"),
        versionProbe: () => "0.84.4",
        nativeRegistryProbe: () => undefined,
        runCommand: (_args, options) => {
          runtimeCwd = options.cwd;
          return { status: 0, stdout: `${JSON.stringify({ type: "agent_end", stopReason: "stop" })}\n`, stderr: "" };
        },
      });

      const result = await deployWithPi({ team: "builder", mode: "implement", repo: requestedRepo, background: true }, adapter);
      assert.equal(result.status, "success", result.reason);
      assert.ok(captured?.executionPlan);
      const plan = captured.executionPlan;
      const primer = readFileSync(captured.primerPath, "utf8");
      const started = getDeploymentEvents(result.deploymentId!).find((event) => event.event === "started");
      observations.push({ plan, primer, repositoryLease: captured.repositoryLease, registryRepo: started?.repo, runtimeCwd });
    }

    for (const observation of observations) {
      assert.equal(Object.isFrozen(observation.plan), true);
      assert.equal(observation.plan.repoKey, "pa-platform");
      assert.equal(observation.plan.repoRoot, repo);
      assert.equal(observation.plan.worktreeRoot, repo);
      assert.equal(observation.plan.repositoryCwd, repo);
      assert.equal(observation.plan.memoryDocumentRoot, repo);
      assert.equal(observation.plan.environment.PA_REPO, repo);
      assert.equal(observation.plan.environment.PA_WORKTREE_ROOT, repo);
      assert.equal(observation.plan.environment.PA_REPO_ROOT, repo);
      assert.equal(observation.plan.userObjectiveOverride, undefined);
      assertBuilderExclusiveRepositoryAdmission(observation.plan, observation.primer);
      assert.equal(observation.plan.repositoryAdmission.launchMode, "background");
      assert.equal(observation.plan.repositoryAdmission.force, false);
      assert.equal(observation.plan.repositoryAdmission.gitSnapshot?.dirty, false);
      assert.ok(observation.repositoryLease?.ownershipToken);
      assert.equal(observation.repositoryLease?.canonicalRepoRoot, repo);
      assert.equal(observation.repositoryLease?.repositoryGitDir, observation.plan.repositoryGitDir);
      assert.equal(observation.repositoryLease?.repositoryGitCommonDir, observation.plan.repositoryGitCommonDir);
      assert.equal(observation.runtimeCwd, repo);
      assert.equal(observation.registryRepo, repo);
      assert.equal(observation.primer.match(/^## Additional Instructions$/gm)?.length, 1);
      assert.match(observation.primer, /No user objective override was provided/);
      assert.match(observation.primer, /^repo_key: pa-platform$/m);
      assert.match(observation.primer, new RegExp(`^repo_root: ${escapeRegExp(repo)}$`, "m"));
      assert.match(observation.primer, new RegExp(`^repo: ${escapeRegExp(repo)}$`, "m"));
      assert.match(observation.primer, new RegExp(`^  PA_REPO: ${escapeRegExp(repo)}$`, "m"));
    }
    assert.deepEqual(
      observations.map(({ plan, registryRepo, runtimeCwd }) => ({ key: plan.repoKey, root: plan.repoRoot, paRepo: plan.environment.PA_REPO, memoryRoot: plan.memoryDocumentRoot, registryRepo, runtimeCwd })),
      [0, 1].map(() => ({ key: "pa-platform", root: repo, paRepo: repo, memoryRoot: repo, registryRepo: repo, runtimeCwd: repo })),
    );
    assert.deepEqual(gitState.readOperations(), []);
  });
});

test("PPA rejects invalid and ambiguous repository inputs before preflight or runtime spawn", async () => {
  await withPiEnv(async (root) => {
    const repo = join(root, "repo");
    const worktree = join(root, "linked-worktree");
    git(["worktree", "add", "-b", "feature/rejected-explicit-worktree", worktree], repo);
    let preflights = 0;
    let spawns = 0;
    const adapter = stubAdapter({
      preflight: async () => { preflights += 1; },
      onSpawn: () => { spawns += 1; },
    });
    const invalid = await deployWithPi({ team: "builder", mode: "implement", repo: worktree }, adapter);
    assert.equal(invalid.status, "failed");
    assert.match(invalid.reason ?? "", /registered project paths only/);
    assert.ok((invalid.reason ?? "").length <= 2000);

    const second = join(root, "registered-worktree");
    const ambiguous = join(root, "ambiguous-worktree");
    git(["worktree", "add", "-b", "feature/registered-worktree", second], repo);
    git(["worktree", "add", "-b", "feature/ambiguous-worktree", ambiguous], repo);
    writeFileSync(join(root, "config", "repos.yaml"), `repos:\n  first:\n    path: ${repo}\n  second:\n    path: ${second}\n`);
    const rejected = await deployWithPi({ team: "builder", mode: "implement", repo: ambiguous }, adapter);
    assert.equal(rejected.status, "failed");
    assert.match(rejected.reason ?? "", /linked Git working tree/);
    assert.ok((rejected.reason ?? "").length <= 2000);
    assert.equal(preflights, 0);
    assert.equal(spawns, 0);
  });
});

test("unattended foreground registry completion stays staged and running until PTY exit", async () => {
  await withPiEnv(async () => {
    let deployId = "";
    let deployDir = "";
    let resolveSpawn!: (result: SpawnResult) => void;
    const adapter = stubAdapter({
      onSpawn: (opts) => { deployId = opts.deployId; deployDir = getDeployPaths(opts.deployId).deployDir; },
      result: (sessionId) => new Promise<SpawnResult>((resolve) => { resolveSpawn = resolve; }).then((result) => ({ ...result, sessionId, metadata: { ...(result.metadata ?? {}), sessionId } })),
    });
    const deploymentPromise = deployWithPi({ team: "builder", mode: "implement" }, adapter);
    await nextTick();
    assert.ok(deployId);

    const previousExecutionMode = process.env["PA_PI_EXECUTION_MODE"];
    const previousDeploymentId = process.env["PA_DEPLOYMENT_ID"];
    const previousDeploymentDir = process.env["PA_DEPLOYMENT_DIR"];
    process.env["PA_PI_EXECUTION_MODE"] = "foreground";
    process.env["PA_DEPLOYMENT_ID"] = deployId;
    process.env["PA_DEPLOYMENT_DIR"] = deployDir;
    const stdout: string[] = [];
    const stderr: string[] = [];
    let result: Awaited<typeof deploymentPromise>;
    try {
      const code = await runCoreCommand([
        "registry", "complete", deployId,
        "--status", "success",
        "--summary", "unattended objective complete",
        "--log-file", "/tmp/foreground-session.md",
        "--rating-overall", "4",
        "--rating-quality", "5",
      ], { binaryName: "ppa", io: { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) } });
      assert.equal(code, 0);
      assert.deepEqual(stderr, []);
      assert.doesNotMatch(stdout.join("\n"), new RegExp(`^Completed ${deployId}`, "m"));
      assert.equal(queryDeploymentStatus(deployId)?.status, "running");
      assert.equal(getDeploymentEvents(deployId).filter((event) => event.event === "completed" || event.event === "crashed").length, 0);
      assert.equal(statSync(join(deployDir, PI_FOREGROUND_COMPLETION_FILE)).mode & 0o777, 0o600);
      const staged = readPiForegroundCompletion(deployDir);
      assert.equal(staged?.status, "success");
      assert.equal(staged?.summary, "unattended objective complete");
      assert.equal(staged?.logFile, "/tmp/foreground-session.md");
      assert.equal(staged?.rating?.overall, 4);
      assert.equal(staged?.rating?.quality, 5);
    } finally {
      restore("PA_PI_EXECUTION_MODE", previousExecutionMode);
      restore("PA_DEPLOYMENT_ID", previousDeploymentId);
      restore("PA_DEPLOYMENT_DIR", previousDeploymentDir);
      resolveSpawn({ exitCode: 0 });
      result = await deploymentPromise;
    }

    assert.equal(result.status, "success");
    const terminal = getDeploymentEvents(deployId).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.status, "success");
    assert.equal(terminal[0]?.summary, "unattended objective complete");
    assert.equal(terminal[0]?.log_file, "/tmp/foreground-session.md");
    assert.equal(terminal[0]?.rating?.overall, 4);
    assert.equal(terminal[0]?.rating?.quality, 5);
    assert.equal(existsSync(join(deployDir, PI_FOREGROUND_COMPLETION_FILE)), false);
  });
});

test("foreground exit publishes staged partial and failed mappings with payload preservation", async () => {
  for (const stagedStatus of ["partial", "failed"] as const) {
    await withPiEnv(async () => {
      let deploymentId = "";
      let deployDir = "";
      const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({
        onSpawn: (opts) => { deploymentId = opts.deployId; deployDir = getDeployPaths(opts.deployId).deployDir; },
        result: (sessionId) => {
          writePiForegroundCompletion(deployDir, {
            type: "registry_complete",
            deploymentId,
            status: stagedStatus,
            timestamp: "2026-08-30T00:00:00.000Z",
            summary: `${stagedStatus} staged summary`,
            logFile: `/tmp/${stagedStatus}.md`,
            rating: { source: "agent", overall: 3, productivity: 4, quality: 3, efficiency: 2, insight: 3 },
            fallback: true,
          });
          return { sessionId, exitCode: 0, metadata: { sessionId } };
        },
      }));

      assert.equal(result.status, stagedStatus === "failed" ? "failed" : "success");
      const terminal = getDeploymentEvents(deploymentId).filter((event) => event.event === "completed" || event.event === "crashed");
      assert.equal(terminal.length, 1);
      assert.equal(terminal[0]?.event, "completed");
      assert.equal(terminal[0]?.status, stagedStatus);
      assert.equal(terminal[0]?.summary, `${stagedStatus} staged summary`);
      assert.equal(terminal[0]?.log_file, `/tmp/${stagedStatus}.md`);
      assert.deepEqual(terminal[0]?.rating, { source: "agent", overall: 3, productivity: 4, quality: 3, efficiency: 2, insight: 3 });
      assert.equal(terminal[0]?.fallback, true);
      assert.equal(terminal[0]?.exit_code, stagedStatus === "failed" ? 1 : 0);
      assert.equal(readPiTerminalStatus(deployDir)?.stopReason, stagedStatus === "failed" ? "error" : "stop");
      assert.equal(existsSync(join(deployDir, PI_FOREGROUND_COMPLETION_FILE)), false);
    });
  }
});

test("malformed foreground completion sidecars fall back without publishing before Pi exits", async () => {
  await withPiEnv(async () => {
    let deployId = "";
    let deployDir = "";
    let resolveSpawn!: (result: SpawnResult) => void;
    const adapter = stubAdapter({
      onSpawn: (opts) => { deployId = opts.deployId; deployDir = getDeployPaths(opts.deployId).deployDir; },
      result: (sessionId) => new Promise<SpawnResult>((resolve) => { resolveSpawn = resolve; }).then((result) => ({ ...result, sessionId, metadata: { ...(result.metadata ?? {}), sessionId } })),
    });
    const deploymentPromise = deployWithPi({ team: "builder", mode: "implement" }, adapter);
    await nextTick();
    writeFileSync(join(deployDir, PI_FOREGROUND_COMPLETION_FILE), "{malformed\n", { mode: 0o600 });
    assert.equal(getDeploymentEvents(deployId).filter((event) => event.event === "completed" || event.event === "crashed").length, 0);
    resolveSpawn({ exitCode: 0 });
    const result = await deploymentPromise;
    assert.equal(result.status, "success");
    const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.status, "partial");
    assert.match(terminal[0]?.summary ?? "", /without a staged completion payload/);
    assert.equal(existsSync(join(deployDir, PI_FOREGROUND_COMPLETION_FILE)), false);
    const diagnostics = readActivityEvents(getDeployPaths(result.deploymentId!).activityLogPath).filter((event) => event.kind === "error");
    assert.match(diagnostics.at(-1)?.body ?? "", /foreground completion sidecar is malformed/);
    assert.ok((diagnostics.at(-1)?.body.length ?? 501) <= 500);
  });
});

test("background registry completion remains immediate and exactly once", async () => {
  await withPiEnv(async (root) => {
    let deployId = "";
    let repositoryToken = "";
    const adapter = stubAdapter({
      onSpawn: (opts) => { deployId = opts.deployId; repositoryToken = opts.repositoryLease?.ownershipToken ?? ""; },
      result: (sessionId) => ({ sessionId, exitCode: 0, metadata: { sessionId, pending: true, supervisorPid: process.pid, pid: process.pid, repositoryLeaseTransferred: true } }),
    });
    const deployed = await deployWithPi({ team: "builder", mode: "implement", background: true }, adapter);
    assert.equal(deployed.status, "pending");

    const previousExecutionMode = process.env["PA_PI_EXECUTION_MODE"];
    process.env["PA_PI_EXECUTION_MODE"] = "background";
    const stdout: string[] = [];
    try {
      assert.equal(await runCoreCommand([
        "registry", "complete", deployId, "--status", "success", "--summary", "background complete",
      ], { binaryName: "ppa", io: { stdout: (line) => stdout.push(line), stderr: () => {} } }), 0);
    } finally {
      restore("PA_PI_EXECUTION_MODE", previousExecutionMode);
    }
    assert.match(stdout.join("\n"), new RegExp(`Completed ${deployId} with status success`));
    assert.equal(queryDeploymentStatus(deployId)?.status, "success");
    const terminal = getDeploymentEvents(deployId).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.summary, "background complete");
    assert.equal(releaseRepositoryMutationLease({ canonicalRepoRoot: join(root, "repo"), ownershipToken: repositoryToken }).status, "released");
  });
});

test("new foreground Pi deployments omit the adapter deadline but retain timeout metadata", async () => {
  await withPiEnv(async () => {
    let captured: SpawnOpts | undefined;
    const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({ onSpawn: (opts) => { captured = opts; } }));
    assert.equal(result.status, "success");
    assert.ok(captured);
    assert.equal(captured.mode, "foreground");
    assert.equal(Object.hasOwn(captured, "timeoutMs"), false);
    assert.equal(captured.timeoutMs, undefined);
    assertTimeoutMetadata(captured, 3600);
  });
});

test("new background Pi deployments omit adapter deadlines while retaining planning metadata", async () => {
  await withPiEnv(async () => {
    let captured: SpawnOpts | undefined;
    const result = await deployWithPi({ team: "builder", mode: "implement", background: true, timeout: 2400 }, stubAdapter({ onSpawn: (opts) => { captured = opts; } }));
    assert.equal(result.status, "success");
    assert.ok(captured);
    assert.equal(captured.mode, "background");
    assert.equal(Object.hasOwn(captured, "timeoutMs"), false);
    assertTimeoutMetadata(captured, 2400);
  });
});

test("Pi mode planning wins over the parent environment and does not affect a sibling override", async () => {
  await withPiEnv(async (root) => {
    writeFileSync(join(root, "teams", "budget.yaml"), "name: budget\ntimeout: 10800\ndefault_mode: plan\ndeploy_modes:\n  - { id: plan, timeout: 86400 }\n  - { id: team }\n");
    process.env.PA_MAX_RUNTIME = "7200";
    const seen: SpawnOpts[] = [];
    const adapter = stubAdapter({ onSpawn: opts => { seen.push(opts); } });
    for (const options of [{}, { timeout: 1 }, { mode: "team" }] as const) {
      const result = await deployWithPi({ team: "budget", ...options }, adapter);
      assert.equal(result.status, "success", result.reason);
    }
    [86400, 1, 10800].forEach((seconds, index) => assertTimeoutMetadata(seen[index]!, seconds));
    assert.equal(process.env.PA_MAX_RUNTIME, "7200");
  });
});

test("ordinary background termination retains one causal failure with no Git state operation", async () => {
  await withPiEnv(async (_root, gitState) => {
    const launcher = new BackgroundDeploymentProcess(88_001);
    let config: PiBackgroundConfig | undefined;
    const adapter = new PiAdapter({ cwd: tmpdir(), versionProbe: () => "0.84.4", nativeRegistryProbe: () => undefined, supervision: {
      launchBackgroundRunner: ((_runnerPath, configPath) => {
        config = readPiBackgroundConfig(configPath);
        if (config.repositoryHandoffPath) {
          const handoff = readPiRepositoryHandoff(config.repositoryHandoffPath);
          if (handoff.repositoryLease) config.repositoryLease = handoff.repositoryLease;
          if (handoff.repositoryBorrower) config.repositoryBorrower = handoff.repositoryBorrower;
          rmSync(config.repositoryHandoffPath);
          delete config.repositoryHandoffPath;
        }
        writePiSupervisorOwnership(join(configPath, "..", PI_SUPERVISOR_FILE), {
          schemaVersion: 1,
          deploymentId: config.deploymentId,
          ownershipToken: config.ownershipToken,
          state: "active",
          ready: true,
          supervisorPid: launcher.pid,
          childPid: 88_002,
          updatedAt: new Date().toISOString(),
          finalizationDeadlineMs: 5_000,
        });
        return launcher as never;
      }),
    } });
    const deployed = await deployWithPi({ team: "builder", mode: "implement", background: true, timeout: 60 }, adapter);
    assert.equal(deployed.status, "pending");
    assert.equal(config?.timeoutMs, undefined);

    const child = new BackgroundDeploymentProcess(88_002);
    const shutdown = new AbortController();
    let timeoutCallback: (() => void) | undefined;
    let now = 0;
    let gone = false;
    const signals: NodeJS.Signals[] = [];
    const running = runPiBackgroundRunner(config!, { shutdownSignal: shutdown.signal, supervision: {
      spawnProcess: (() => child as never) as never,
      now: () => now,
      sleep: async (milliseconds) => { now += milliseconds; },
      setTimeout: (callback) => { timeoutCallback = callback; return {} as NodeJS.Timeout; },
      clearTimeout: () => {},
      processGroupGone: () => gone,
      sendSignal: (_pid, signal) => {
        signals.push(signal);
        if (signal === "SIGKILL") { gone = true; child.emit("close", 137); }
      },
    } });
    await nextTick();
    assert.equal(timeoutCallback, undefined);
    shutdown.abort("SIGTERM");
    await running;
    const terminal = getDeploymentEvents(deployed.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(terminal.length, 1);
    assert.match(terminal[0]?.summary ?? "", /runner-shutdown:.*SIGTERM/);
    assert.equal(queryDeploymentStatus(deployed.deploymentId!)?.status, "failed");
    assert.ok(now < 5_000);
    assert.deepEqual(gitState.readOperations(), []);
  });
});

test("background standalone, ticketed, resumed and evaluator routes never forward deployment deadlines", async () => {
  await withPiEnv(async () => {
    const captured: SpawnOpts[] = [];
    const adapter = stubAdapter({ onSpawn: opts => { captured.push(opts); }, onResume: opts => { captured.push(opts); } });
    const standalone = await deployWithPi({ team: "builder", mode: "implement", background: true, timeout: 60 }, adapter);
    const ticketed = await deployWithPi({ team: "builder", mode: "implement", background: true, ticket: "PAP-159", timeout: 60 }, adapter);
    const resumed = await deployWithPi({ team: "builder", mode: "implement", background: true, resume: standalone.deploymentId, timeout: 60 }, adapter);
    const evaluator = await deployWithPi({ team: "builder", mode: "implement", background: true, evaluateDeployment: "d-abcdef", timeout: 60 }, adapter);
    for (const result of [standalone, ticketed, resumed, evaluator]) assert.equal(result.status, "success", result.reason);
    assert.equal(captured.length, 4);
    for (const opts of captured) { assert.equal(opts.mode, "background"); assert.equal(Object.hasOwn(opts, "timeoutMs"), false); assertTimeoutMetadata(opts, 60); }
  });
});

test("ticketed, standalone, resume, and evaluator foreground routes share deferred reconciliation without adapter deadlines", async () => {
  await withPiEnv(async () => {
    const captured: Array<{ kind: "spawn" | "resume"; opts: SpawnOpts }> = [];
    let activeOpts: SpawnOpts | undefined;
    const adapter = stubAdapter({
      onSpawn: (opts) => { activeOpts = opts; captured.push({ kind: "spawn", opts }); },
      onResume: (opts) => { activeOpts = opts; captured.push({ kind: "resume", opts }); },
      result: (sessionId) => {
        assert.ok(activeOpts);
        writePiForegroundCompletion(getDeployPaths(activeOpts.deployId).deployDir, {
          type: "registry_complete",
          deploymentId: activeOpts.deployId,
          status: "success",
          timestamp: "2026-08-30T00:00:00.000Z",
          summary: `route complete ${captured.length}`,
        });
        return { sessionId, exitCode: 0, metadata: { sessionId } };
      },
    });
    const standalone = await deployWithPi({ team: "builder", mode: "implement", timeout: 1200 }, adapter);
    const ticketed = await deployWithPi({ team: "builder", mode: "implement", ticket: "PAP-159", timeout: 1200 }, adapter);
    const resumed = await deployWithPi({ team: "builder", mode: "implement", resume: standalone.deploymentId, timeout: 1200 }, adapter);
    const evaluator = await deployWithPi({ team: "builder", mode: "implement", evaluateDeployment: "d-abcdef", timeout: 600 }, adapter);

    for (const result of [standalone, ticketed, resumed, evaluator]) {
      assert.equal(result.status, "success", result.reason);
      const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
      assert.equal(terminal.length, 1);
      assert.equal(terminal[0]?.status, "success");
      assert.equal(existsSync(join(getDeployPaths(result.deploymentId!).deployDir, PI_FOREGROUND_COMPLETION_FILE)), false);
    }
    assert.deepEqual(captured.map((item) => item.kind), ["spawn", "spawn", "resume", "spawn"]);
    assert.ok(captured.every((item) => item.opts.mode === "foreground" && item.opts.timeoutMs === undefined));
    assert.ok(captured.every((item) => item.opts.env?.["PA_PI_EXECUTION_MODE"] === "foreground"));
    assertTimeoutMetadata(captured[0]!.opts, 1200);
    assertTimeoutMetadata(captured[1]!.opts, 1200);
    assertTimeoutMetadata(captured[2]!.opts, 1200);
    assertTimeoutMetadata(captured[3]!.opts, 600);
    assert.equal(getDeploymentEvents(ticketed.deploymentId!)[0]?.ticket_id, "PAP-159");
    assert.equal(getDeploymentEvents(resumed.deploymentId!)[0]?.resumed_from_deployment_id, standalone.deploymentId);
  });
});

test("PAP-267 AC-3/5/6: shared requirements/builder foreground startup preserves persisted UUID, resume and no-spawn gates", async () => {
  for (const team of ["requirements", "builder"]) await withPiEnv(async (root, gitState) => {
    const mode = team === "requirements" ? "consult" : "implement";
    const id = "48c3aa4b-bc54-4772-944e-17f92103c1c1";
    const warning = `Warning: No project session found with id '${id}'; creating a new session with that id.\r\n`;
    const output: string[] = [], invocations: string[][] = [];
    const adapter = new PiAdapter({ cwd: join(root, "repo"), versionProbe: () => "1.0.4", nativeRegistryProbe: () => undefined,
      sessionIdFactory: () => id, supervision: {
        spawnPty: (_file, args) => {
          invocations.push(args);
          const pty = new ForegroundDeploymentPty(() => {});
          setImmediate(() => { pty.emitData(warning); pty.emitExit(0); });
          return pty as never;
        },
        input: new ForegroundDeploymentInput() as never,
        output: { write: (chunk: string) => { output.push(chunk); return true; } } as never,
        persistLine: () => {},
      } });
    const dryRun = await deployWithPi({ team, mode, dryRun: true }, adapter);
    assert.equal(dryRun.status, "pending", dryRun.reason); assert.equal(invocations.length, 0);
    const initial = await deployWithPi({ team, mode }, adapter);
    assert.equal(initial.status, "success", initial.reason); assert.equal(invocations.length, 1);
    assert.equal(output.join(""), "");
    const dir = getDeployPaths(initial.deploymentId!).deployDir;
    const path = join(dir, "session-id-pi.txt");
    assert.equal(readFileSync(path, "utf8"), id + "\n");
    assert.equal(readFileSync(join(dir, "pi.log"), "utf8"), warning);
    const operationsBeforeResume = gitState.readOperations();
    const resumed = await deployWithPi({ team, mode, resume: initial.deploymentId! }, adapter);
    assert.equal(resumed.status, "success", resumed.reason); assert.equal(invocations.length, 2);
    assert.equal(output.join(""), warning);
    assert.equal(readFileSync(path, "utf8"), id + "\n");
    assert.deepEqual(gitState.readOperations(), operationsBeforeResume);
    for (const args of invocations) assert.equal(args[args.indexOf("--session-id") + 1], id);
    assert.equal(readFileSync(join(getDeployPaths(resumed.deploymentId!).deployDir, "session-id-pi.txt"), "utf8"), id + "\n");
    for (const state of ["absent", "empty"]) {
      if (state === "absent") rmSync(path); else writeFileSync(path, "\n");
      const rejected = await deployWithPi({ team, mode, resume: initial.deploymentId! }, adapter);
      assert.equal(rejected.status, "failed");
      assert.match(rejected.reason ?? "", /no Pi session id recorded|empty Pi session id recorded/);
      assert.equal(invocations.length, 2);
      if (state === "absent") assert.equal(existsSync(path), false); else assert.equal(readFileSync(path, "utf8"), "\n");
    }
    if (team === "builder") {
      writeFileSync(join(root, "repo", "dirty.txt"), "no spawn\n");
      const rejected = await deployWithPi({ team, mode, background: true }, adapter);
      assert.equal(rejected.status, "failed"); assert.equal(invocations.length, 2);
    }
  });
});

test("Pi preflight failure is controlled, actionable, and leaves no session file", async () => {
  await withPiEnv(async () => {
    let spawned = 0;
    const adapter = stubAdapter({
      preflight: async () => { throw new Error("Pi version probe timed out after 5ms."); },
      onSpawn: () => { spawned++; },
    });
    const result = await deployWithPi({ team: "builder", mode: "implement" }, adapter);
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /Pi version probe timed out after 5ms/);
    assert.equal(spawned, 0);
    assert.ok(result.deploymentId);
    const paths = getDeployPaths(result.deploymentId!);
    assert.equal(existsSync(join(paths.deployDir, "session-id-pi.txt")), false);
    assert.deepEqual(getDeploymentEvents(result.deploymentId!).map((event) => event.event), ["started", "completed"]);
    assert.equal(getDeploymentEvents(result.deploymentId!)[1]?.status, "failed");
    const errors = readActivityEvents(paths.activityLogPath).filter((event) => event.kind === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0]?.body ?? "", /Pi version probe timed out after 5ms/);
  });
});

test("Pi foreground failure keeps its original reason with no Git state operation", async () => {
  await withPiEnv(async (_root, gitState) => {
    const adapter = stubAdapter({ result: () => ({ exitCode: 1, errorMessage: "model auth failed" }) });
    const result = await deployWithPi({ team: "builder", mode: "implement" }, adapter);
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "model auth failed");
    assert.doesNotMatch(result.reason ?? "", /session id different/);
    assert.ok(result.deploymentId);
    const events = getDeploymentEvents(result.deploymentId!);
    assert.deepEqual(events.map((event) => event.event), ["started", "completed"]);
    assert.equal(events[1]?.summary, "ppa deploy failed: model auth failed");
    const error = readActivityEvents(getDeployPaths(result.deploymentId!).activityLogPath).find((event) => event.kind === "error");
    assert.match(error?.body ?? "", /model auth failed/);
    assert.deepEqual(gitState.readOperations(), []);
  });
});

test("managed Pi outcomes emit one accurate bounded terminal event with original failure content", async () => {
  const secret = "configured-terminal-synthetic-value";
  const previous = process.env["PAP_151_API_KEY"];
  process.env["PAP_151_API_KEY"] = secret;
  try {
    const cases: Array<{ name: string; adapter: ReturnType<typeof stubAdapter>; event: "completed" | "crashed"; status?: "success" | "partial" | "failed"; reason: RegExp }> = [
      { name: "success", adapter: stubAdapter({}), event: "completed", status: "partial", reason: /without a staged completion payload/ },
      { name: "validation", adapter: stubAdapter({ preflight: async () => { throw new Error(`validation failed ${secret}`); } }), event: "completed", status: "failed", reason: /validation failed/ },
      { name: "native-load", adapter: stubAdapter({ preflight: async () => { throw new Error(`native-load: undefined V8 symbol ${secret} ${"x".repeat(3000)}`); } }), event: "completed", status: "failed", reason: /native-load: undefined V8 symbol/ },
      { name: "malformed", adapter: stubAdapter({ result: () => ({ exitCode: 1, errorMessage: `Malformed Pi tool call todo ${secret}` }) }), event: "completed", status: "failed", reason: /Malformed Pi tool call/ },
      { name: "nonzero", adapter: stubAdapter({ result: () => ({ exitCode: 17, errorMessage: `pi exited with code 17 ${secret}` }) }), event: "completed", status: "failed", reason: /code 17/ },
      { name: "launcher", adapter: stubAdapter({ result: () => { throw new Error(`launcher exception ${secret}`); } }), event: "crashed", reason: /launcher exception/ },
    ];
    for (const item of cases) {
      await withPiEnv(async () => {
        const result = await deployWithPi({ team: "builder", mode: "implement" }, item.adapter);
        assert.equal(result.status, item.name === "success" ? "success" : "failed", item.name);
        const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
        assert.equal(terminal.length, 1, item.name);
        assert.equal(terminal[0]?.event, item.event, item.name);
        assert.notEqual(terminal[0]?.fallback, true, item.name);
        if (item.status) assert.equal(terminal[0]?.status, item.status, item.name);
        const diagnostic = String(terminal[0]?.summary ?? terminal[0]?.error ?? "");
        assert.match(diagnostic, item.reason, item.name);
        assert.ok(diagnostic.length <= 2000, item.name);
        if (item.name !== "success") assert.match(diagnostic, new RegExp(secret), item.name);
        const paths = getDeployPaths(result.deploymentId!);
        const marker = readPiTerminalStatus(paths.deployDir);
        assert.equal(marker?.stopReason, item.name === "success" ? "stop" : "error", item.name);
        assert.equal(marker?.error, item.name === "success" ? undefined : diagnostic, item.name);
        assert.equal(statSync(join(paths.deployDir, "pi-terminal-status.json")).mode & 0o777, 0o600, item.name);
        const statusText = readFileSync(join(paths.deployDir, "pi-terminal-status.json"), "utf8");
        if (item.name !== "success") assert.match(statusText, new RegExp(secret), item.name);
        const activities = readActivityEvents(paths.activityLogPath);
        for (const activity of activities) assert.ok(activity.body.length <= 500, item.name);
        if (item.name !== "success") {
          assert.ok(activities.some((activity) => activity.body.includes(secret)), item.name);
          const auditPath = join(paths.deployDir, "pi-redaction-audit.jsonl");
          const audit = readFileSync(auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { surfaceId: string; ruleId: string });
          for (const surface of ["activity", "registry-diagnostic", "terminal-status", "deploy-diagnostic"]) assert.ok(audit.some((record) => record.surfaceId === surface), `${item.name}:${surface}`);
          assert.ok(audit.some((record) => record.ruleId === "configured-value"), item.name);
          assert.equal(statSync(auditPath).mode & 0o777, 0o600, item.name);
        }
      });
    }
  } finally {
    restore("PAP_151_API_KEY", previous);
  }
});

test("deploy reconciliation replaces a turn marker with the authoritative exit outcome", async () => {
  await withPiEnv(async () => {
    const turnTimestamp = "2026-08-28T00:00:00.000Z";
    let deployDir = "";
    const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({
      onSpawn: (opts) => { deployDir = getDeployPaths(opts.deployId).deployDir; },
      result: (sessionId) => {
        writePiTerminalStatus(deployDir, { type: "agent_end", stopReason: "stop", timestamp: turnTimestamp });
        return { sessionId, exitCode: 0, metadata: { sessionId } };
      },
    }));
    assert.equal(result.status, "success");
    const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.status, "partial");
    assert.notEqual(terminal[0]?.timestamp, turnTimestamp);
    assert.equal(readPiTerminalStatus(deployDir)?.timestamp, terminal[0]?.timestamp);
  });
});

test("background supervisor honors an agent-owned successful terminal registry event", async () => {
  await withPiEnv(async () => {
    let deploymentId = "";
    const result = await deployWithPi({ team: "builder", mode: "implement", background: true }, stubAdapter({
      onSpawn: (opts) => { deploymentId = opts.deployId; },
      result: (sessionId) => {
        appendRegistryEvent({ deployment_id: deploymentId, team: "builder", event: "completed", timestamp: "2026-08-28T05:20:45.081Z", status: "success", summary: "attachment summary" });
        return { sessionId, exitCode: 0, metadata: { sessionId, pending: true, monitor: { completion: Promise.resolve({ status: 0, stdout: "", stderr: "" }) } } };
      },
    }));
    assert.equal(result.status, "pending");
    await nextTick();
    const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.summary, "attachment summary");
    const marker = readPiTerminalStatus(getDeployPaths(result.deploymentId!).deployDir);
    assert.equal(marker?.stopReason, "stop");
    assert.equal(marker?.timestamp, "2026-08-28T05:20:45.081Z");
  });
});

test("supervisor fails closed when an agent-owned crash conflicts with adapter success", async () => {
  await withPiEnv(async () => {
    let deploymentId = "";
    const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({
      onSpawn: (opts) => { deploymentId = opts.deployId; },
      result: (sessionId) => {
        appendRegistryEvent({ deployment_id: deploymentId, team: "builder", event: "crashed", timestamp: "2026-08-28T05:20:45.081Z", error: "agent shutdown failed", exit_code: 1 });
        return { sessionId, exitCode: 0, metadata: { sessionId } };
      },
    }));
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "agent shutdown failed");
    const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.event, "crashed");
    const marker = readPiTerminalStatus(getDeployPaths(result.deploymentId!).deployDir);
    assert.equal(marker?.stopReason, "error");
    assert.equal(marker?.error, "agent shutdown failed");
  });
});

test("foreground fatal exit overrides staged successful and partial completion payloads", async () => {
  for (const stagedStatus of ["success", "partial"] as const) {
    await withPiEnv(async () => {
      let deploymentId = "";
      let deployDir = "";
      const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({
        onSpawn: (opts) => { deploymentId = opts.deployId; deployDir = getDeployPaths(opts.deployId).deployDir; },
        result: (sessionId) => {
          writePiForegroundCompletion(deployDir, {
            type: "registry_complete",
            deploymentId,
            status: stagedStatus,
            timestamp: "2026-08-30T00:00:00.000Z",
            summary: `staged ${stagedStatus} must not win`,
            rating: { source: "agent", overall: 5 },
          });
          return { sessionId, exitCode: 17, errorMessage: "Pi exited fatally with code 17", metadata: { sessionId } };
        },
      }));
      assert.equal(result.status, "failed");
      const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
      assert.equal(terminal.length, 1);
      assert.equal(terminal[0]?.status, "failed");
      assert.match(terminal[0]?.summary ?? "", /fatally with code 17/);
      assert.notEqual(terminal[0]?.summary, `staged ${stagedStatus} must not win`);
      assert.equal(terminal[0]?.rating, undefined);
      assert.ok((terminal[0]?.summary?.length ?? 2_001) <= 2_000);
      assert.equal(existsSync(join(deployDir, PI_FOREGROUND_COMPLETION_FILE)), false);
      const diagnostics = readActivityEvents(getDeployPaths(result.deploymentId!).activityLogPath).filter((event) => event.kind === "error");
      assert.ok(diagnostics.length > 0);
      assert.ok(diagnostics.every((event) => event.body.length <= 500));
    });
  }
});

test("real foreground cleanup failures override staged success exactly once", async () => {
  for (const failure of ["exit-17", "cleanup-deadline"] as const) {
    await withPiEnv(async () => {
      let now = 0;
      let running = true;
      const input = new ForegroundDeploymentInput();
      const output = { write() { return true; } };
      let pty!: ForegroundDeploymentPty;
      pty = new ForegroundDeploymentPty(() => {}, failure === "exit-17" ? 77_017 : 77_099, (signal) => {
        if (failure === "exit-17" && signal === "SIGTERM") {
          running = false;
          queueMicrotask(() => pty.emitExit(17));
        }
      });
      const adapter = new PiAdapter({ cwd: tmpdir(), versionProbe: () => "0.84.4", nativeRegistryProbe: () => undefined, supervision: {
        spawnPty: () => pty as never, input: input as never, output: output as never,
        processExists: () => running,
        now: () => now,
        sleep: async (milliseconds) => { now += milliseconds; },
      } });
      const deploymentPromise = deployWithPi({ team: "builder", mode: "implement" }, adapter);
      await nextTick();
      const live = queryDeploymentStatuses()[0];
      assert.ok(live);
      const deployDir = getDeployPaths(live.deploy_id).deployDir;
      writePiForegroundCompletion(deployDir, {
        type: "registry_complete",
        deploymentId: live.deploy_id,
        status: "success",
        timestamp: "2026-08-30T00:00:00.000Z",
        summary: `staged success must not survive ${failure}`,
        rating: { source: "agent", overall: 5 },
      });

      const cleanupStartedAt = now;
      input.emit("end");
      const result = await deploymentPromise;
      assert.equal(result.status, "failed", failure);
      assert.match(result.reason ?? "", failure === "exit-17" ? /Pi exited with code 17/ : /PTY child exit was not confirmed before cleanup deadline/);
      const terminal = getDeploymentEvents(live.deploy_id).filter((event) => event.event === "completed" || event.event === "crashed");
      assert.equal(terminal.length, 1, failure);
      assert.equal(terminal[0]?.status, "failed", failure);
      assert.notEqual(terminal[0]?.summary, `staged success must not survive ${failure}`);
      assert.equal(terminal[0]?.rating, undefined);
      assert.equal(queryDeploymentStatus(live.deploy_id)?.status, "failed");
      assert.equal(existsSync(join(deployDir, PI_FOREGROUND_COMPLETION_FILE)), false);
      assert.deepEqual(pty.signals, failure === "exit-17" ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"]);
      assert.ok(now - cleanupStartedAt <= 4_900);
      assert.equal(input.isRaw, false);
    });
  }
});

test("foreground supervisor replaces agent success when adapter settlement fails", async () => {
  for (const item of [
    { name: "nonzero", result: (sessionId: string) => ({ sessionId, exitCode: 17, errorMessage: "Pi exited with code 17", metadata: { sessionId } }), reason: /code 17/, exitCode: 17 },
    { name: "semantic", result: (sessionId: string) => ({ sessionId, exitCode: 0, metadata: { sessionId, terminalError: "terminal semantic error" } }), reason: /semantic error/, exitCode: 1 },
  ]) {
    await withPiEnv(async () => {
      let deploymentId = "";
      const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({
        onSpawn: (opts) => { deploymentId = opts.deployId; },
        result: (sessionId) => {
          appendRegistryEvent({ deployment_id: deploymentId, team: "builder", event: "completed", timestamp: "2026-08-28T05:20:45.081Z", status: "success", summary: "agent claimed success", exit_code: 0 });
          writePiTerminalStatus(getDeployPaths(deploymentId).deployDir, { type: "agent_end", stopReason: "stop", timestamp: "2026-08-28T05:20:45.081Z" });
          return item.result(sessionId);
        },
      }));
      assert.equal(result.status, "failed", item.name);
      assert.match(result.reason ?? "", item.reason, item.name);
      const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
      assert.equal(terminal.length, 1, item.name);
      assert.equal(terminal[0]?.status, "failed", item.name);
      assert.equal(terminal[0]?.exit_code, item.exitCode, item.name);
      assert.match(terminal[0]?.summary ?? "", item.reason, item.name);
      assert.equal(queryDeploymentStatus(result.deploymentId!)?.status, "failed", item.name);
      const marker = readPiTerminalStatus(getDeployPaths(result.deploymentId!).deployDir);
      assert.equal(marker?.stopReason, "error", item.name);
      assert.match(marker?.error ?? "", item.reason, item.name);
    });
  }
});

test("launcher failure replaces an agent success with one crashed representation", async () => {
  await withPiEnv(async () => {
    let deploymentId = "";
    const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({
      onSpawn: (opts) => { deploymentId = opts.deployId; },
      result: () => {
        appendRegistryEvent({ deployment_id: deploymentId, team: "builder", event: "completed", timestamp: "2026-08-28T05:20:45.081Z", status: "success", summary: "agent claimed success", exit_code: 0 });
        throw new Error("launcher settlement failed");
      },
    }));
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "launcher settlement failed");
    const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.event, "crashed");
    assert.equal(terminal[0]?.exit_code, 1);
    assert.equal(readPiTerminalStatus(getDeployPaths(result.deploymentId!).deployDir)?.stopReason, "error");
  });
});

test("background supervisor replaces agent success and stop marker after failed settlement", async () => {
  await withPiEnv(async () => {
    let deploymentId = "";
    const result = await deployWithPi({ team: "builder", mode: "implement", background: true }, stubAdapter({
      onSpawn: (opts) => { deploymentId = opts.deployId; },
      result: (sessionId) => {
        appendRegistryEvent({ deployment_id: deploymentId, team: "builder", event: "completed", timestamp: "2026-08-28T05:20:45.081Z", status: "success", summary: "agent claimed success", exit_code: 0 });
        writePiTerminalStatus(getDeployPaths(deploymentId).deployDir, { type: "agent_end", stopReason: "stop", timestamp: "2026-08-28T05:20:45.081Z" });
        return { sessionId, exitCode: 0, metadata: { sessionId, pending: true, monitor: { completion: Promise.resolve({ status: 17, stdout: "", stderr: "Pi exited with code 17" }) } } };
      },
    }));
    assert.equal(result.status, "pending");
    await nextTick();
    const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.status, "failed");
    assert.equal(terminal[0]?.exit_code, 17);
    assert.match(terminal[0]?.summary ?? "", /code 17/);
    assert.equal(queryDeploymentStatus(result.deploymentId!)?.status, "failed");
    assert.equal(readPiTerminalStatus(getDeployPaths(result.deploymentId!).deployDir)?.stopReason, "error");
  });
});

test("background terminal diagnostics cannot retain success status or exit zero", async () => {
  await withPiEnv(async () => {
    const adapter = stubAdapter({ result: (sessionId) => ({
      sessionId,
      exitCode: 0,
      metadata: {
        sessionId,
        pending: true,
        monitor: { completion: Promise.resolve({ status: 0, stdout: "", stderr: "", metadata: { terminalError: "Malformed Pi tool call todo" } }) },
      },
    }) });
    const result = await deployWithPi({ team: "builder", mode: "implement", background: true }, adapter);
    assert.equal(result.status, "pending");
    await nextTick();
    const terminal = getDeploymentEvents(result.deploymentId!).filter((event) => event.event === "completed" || event.event === "crashed");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]?.event, "completed");
    assert.equal(terminal[0]?.status, "failed");
    assert.equal(terminal[0]?.exit_code, 1);
    assert.match(terminal[0]?.summary ?? "", /^ppa deploy failed: Malformed Pi tool call todo$/);
    assert.notEqual(terminal[0]?.fallback, true);
  });
});

test("Pi successful results still require both authoritative session IDs", async () => {
  for (const resultFor of [
    () => ({ exitCode: 0, metadata: { sessionId: "authoritative-session-id" } }),
    () => ({ exitCode: 0, sessionId: "authoritative-session-id", metadata: {} }),
    () => ({ exitCode: 0, sessionId: "wrong-session-id", metadata: { sessionId: "authoritative-session-id" } }),
  ]) {
    await withPiEnv(async () => {
      const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({ result: resultFor }));
      assert.equal(result.status, "failed");
      assert.match(result.reason ?? "", /Pi adapter returned a session id different/);
      assert.ok(result.deploymentId);
      assert.equal(readFileSync(join(getDeployPaths(result.deploymentId!).deployDir, "session-id-pi.txt"), "utf8").trim(), "authoritative-session-id");
      assert.deepEqual(getDeploymentEvents(result.deploymentId!).map((event) => event.event), ["started", "crashed"]);
    });
  }
});


test("managed Pi deployment keeps provider, model, and ticket identity aligned", async () => {
  await withPiEnv(async () => {
    let captured: SpawnOpts | undefined;
    const result = await deployWithPi({ team: "builder", mode: "implement", provider: "openai", model: "openai/gpt-5.6-luna", ticket: "PAP-151", objective: "Verify {{TICKET_ID}}" }, stubAdapter({ onSpawn: (opts) => { captured = opts; } }));
    assert.equal(result.status, "success");
    assert.equal(captured?.model, "gpt-5.6-luna");
    assert.equal(captured?.env?.["PA_PROVIDER"], "openai-codex");
    assert.equal(captured?.env?.["PA_MODEL"], "gpt-5.6-luna");
    assert.equal(captured?.env?.["PA_TICKET_ID"], "PAP-151");
    assert.equal(captured?.executionPlan?.ticket, "PAP-151");
    const primer = readFileSync(captured!.primerPath, "utf8");
    assert.match(primer, /PA_PROVIDER: openai-codex/);
    assert.match(primer, /PA_MODEL: gpt-5.6-luna/);
    assert.match(primer, /> \*\*Ticket:\*\* PAP-151/);
    assert.match(primer, /ticket_id: PAP-151/);
    assert.match(primer, /^## Additional Instructions\n\nVerify \{\{TICKET_ID\}\}$/m);
    assert.match(primer, /objective: Verify \{\{TICKET_ID\}\}/);
    const resolution = readActivityEvents(getDeployPaths(result.deploymentId!).activityLogPath)[0];
    assert.deepEqual(resolution?.metadata, { provider: "openai-codex", model: "gpt-5.6-luna", resolution: "cli" });
    const started = getDeploymentEvents(result.deploymentId!)[0];
    assert.equal(started?.provider, "openai-codex");
    assert.equal(started?.models?.team, "gpt-5.6-luna");
    assert.equal(started?.ticket_id, "PAP-151");
  });
});

test("active builder and requirements modes keep one normalized pair across Pi evidence", async () => {
  await withPiEnv(async (root) => {
    writeFileSync(join(root, "teams", "builder.yaml"), [
      "name: builder", "description: Builder", "objective: Build", "agents: []", "deploy_modes:",
      "  - id: implement", "    label: Implement", "    provider: openai", "    model: openai/gpt-6.1-sol",
      "  - id: orchestrator", "    label: Orchestrator", "    provider: openai", "    model: openai/gpt-6-astra",
    ].join("\n") + "\n");
    writeFileSync(join(root, "teams", "requirements.yaml"), [
      "name: requirements", "description: Requirements", "objective: Review", "agents: []", "deploy_modes:",
      "  - id: consult", "    label: Consult", "    provider: openai", "    model: openai/gpt-6.1-sol",
    ].join("\n") + "\n");
    const invocations: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const adapter = new PiAdapter({
      versionProbe: () => "0.84.4",
      nativeRegistryProbe: () => undefined,
      runCommand: (args, opts) => {
        invocations.push({ args, env: opts.env });
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    for (const [team, mode, model] of [["builder", "implement", "gpt-6.1-sol"], ["builder", "orchestrator", "gpt-6-astra"], ["requirements", "consult", "gpt-6.1-sol"]] as const) {
      const result = await deployWithPi({ team, mode }, adapter);
      assert.equal(result.status, "success", result.reason);
      const invocation = invocations.at(-1)!;
      const modelIndex = invocation.args.indexOf("--model");
      const providerIndex = invocation.args.indexOf("--provider");
      assert.equal(invocation.args[modelIndex + 1], model);
      assert.equal(invocation.args[providerIndex + 1], "openai-codex");
      assert.equal(invocation.env["PA_PROVIDER"], "openai-codex");
      assert.equal(invocation.env["PA_MODEL"], model);
      const paths = getDeployPaths(result.deploymentId!);
      const primer = readFileSync(join(paths.deployDir, "primer.md"), "utf8");
      assert.match(primer, /PA_PROVIDER: openai-codex/);
      assert.ok(primer.includes(`PA_MODEL: ${model}`));
      const resolution = readActivityEvents(paths.activityLogPath)[0];
      assert.deepEqual(resolution?.metadata, { provider: "openai-codex", model, resolution: "mode" });
      const started = getDeploymentEvents(result.deploymentId!)[0];
      assert.equal(started?.provider, "openai-codex");
      assert.equal(started?.models?.team, model);
    }
  });
});

test("PPA defaults to Sol and uses one normalized pair for spawn, env, primer, and registry", async () => {
  await withPiEnv(async () => {
    let captured: SpawnOpts | undefined;
    const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({ onSpawn: (opts) => { captured = opts; } }));
    assert.equal(result.status, "success");
    assert.equal(captured?.model, "gpt-6.1-sol");
    assert.equal(captured?.env?.["PA_PROVIDER"], "openai-codex");
    assert.equal(captured?.env?.["PA_MODEL"], "gpt-6.1-sol");
    assert.match(readFileSync(captured!.primerPath, "utf8"), /PA_PROVIDER: openai-codex/);
    assert.match(readFileSync(captured!.primerPath, "utf8"), /PA_MODEL: gpt-6\.1-sol/);
    const resolution = readActivityEvents(getDeployPaths(result.deploymentId!).activityLogPath)[0];
    assert.equal(resolution?.body, "Resolved Pi runtime openai-codex/gpt-6.1-sol");
    assert.deepEqual(resolution?.metadata, { provider: "openai-codex", model: "gpt-6.1-sol", resolution: "default" });
    const started = getDeploymentEvents(result.deploymentId!)[0];
    assert.equal(started?.provider, "openai-codex");
    assert.equal(started?.models?.team, "gpt-6.1-sol");
  });
});

test("PPA rejects unsupported and provider-qualified mismatched pairs", () => {
  assert.throws(
    () => resolvePiRuntimeConfig(Object.freeze({ provider: "anthropic", model: "claude-sonnet-4-6", source: "mode" })),
    /provider field is unsupported.*anthropic\/claude-sonnet-4-6/,
  );
  assert.throws(
    () => resolvePiRuntimeConfig(Object.freeze({ provider: "openai", model: "anthropic/claude-sonnet-4-6", source: "mode" })),
    /provider and model fields do not match.*openai\/anthropic\/claude-sonnet-4-6/,
  );
});

test("PPA rejects partial and mismatched CLI pairs before Pi preflight or spawn", async () => {
  await withPiEnv(async () => {
    for (const item of [
      { request: { provider: "openai" }, reason: /--model is required when --provider is supplied/ },
      { request: { model: "openai\/gpt-5.6-luna" }, reason: /--provider is required when --model is supplied/ },
      { request: { provider: "openai", model: "deepseek\/deepseek-v4-pro" }, reason: /provider and model fields do not match/ },
    ]) {
      let preflights = 0;
      let spawns = 0;
      const adapter = stubAdapter({ preflight: async () => { preflights++; }, onSpawn: () => { spawns++; } });
      const result = await deployWithPi({ team: "builder", mode: "implement", ...item.request }, adapter);
      assert.equal(result.status, "failed");
      assert.match(result.reason ?? "", item.reason);
      assert.equal(preflights, 0);
      assert.equal(spawns, 0);
      assert.deepEqual(getDeploymentEvents(result.deploymentId!).map((event) => event.event), ["completed"]);
      const marker = readPiTerminalStatus(getDeployPaths(result.deploymentId!).deployDir);
      assert.equal(marker?.stopReason, "error");
      assert.match(marker?.error ?? "", item.reason);
    }
  });
});

for (const project of ["pa-platform", "mismatch"]) test(`PAP-469 Pi preview and spawn both save the configured team instruction for ${project}`, async () => {
  await withPiEnv(async root => {
    const path = join(root, "teams/requirements.yaml");
    writeFileSync(path, readFileSync(path, "utf8").replace("    label: Consult",
      `    label: Consult\n    project_guides: {${project}: [teams/identity.md, teams/project.md], other: [teams/missing.md]}`) + "instruction: teams/identity.md\n");
    writeFileSync(join(root, "teams/project.md"), "PROJECT-ONLY");
    const launches: SpawnOpts[] = [];
    const adapter = stubAdapter({ onSpawn: opts => launches.push(opts) });
    const request = { team: "requirements", mode: "consult", repo: "pa-platform", ticket: "PAP-198" };
    const missing = await deployWithPi({ ...request, dryRun: true }, adapter);
    assert.equal(missing.status, "failed");
    assert.match(missing.reason ?? "", /instruction.*missing/i);
    assert.equal(launches.length, 0);
    writeFileSync(join(root, "teams/identity.md"), "DEPLOY-IDENTITY-469");
    const preview = await deployWithPi({ ...request, dryRun: true }, adapter);
    assert.equal(preview.status, "pending", preview.reason);
    assert.equal(launches.length, 0);
    const result = await deployWithPi(request, adapter);
    assert.equal(result.status, "success", result.reason);
    assert.equal(launches.length, 1);
    for (const file of [join(getDeployPaths(preview.deploymentId!).deployDir, "primer.md"), launches[0]!.primerPath]) {
      assert.equal(readFileSync(file, "utf8").split("PROJECT-ONLY").length, project === "pa-platform" ? 2 : 1);
      assert.equal(readFileSync(file, "utf8").split("DEPLOY-IDENTITY-469").length, 2);
    }
  });
});

test("PAP-469 general resume retains A1 and a fresh launch reads A2", async () => {
  await withPiEnv(async root => {
    writeRogueOneTeamConfig(root);
    const file = join(root, "teams/helper.yaml");
    writeFileSync(file, readFileSync(join(root, "teams/rogue-one.yaml"), "utf8")
      .replace("name: rogue-one", "name: helper")
      .replace("    mode_type: interactive", "    mode_type: interactive\n    session_kind: general\n    requires: [RC-HEADLESS]"));
    const identity = join(root, "docs/identity.md");
    writeFileSync(identity, "TEAM-A1");
    writeFileSync(file, readFileSync(file, "utf8") + "\ninstruction: docs/identity.md\n");
    const warnings: string[] = [];
    let first: SpawnOpts | undefined, continued: SpawnOpts | undefined;
    const adapter = stubAdapter({ onSpawn: opts => { first = opts; }, onResume: opts => { continued = opts; } });
    const hooks = createPiHooks(adapter);
    const stdout: string[] = [];
    const io = { stdout: (line: string) => stdout.push(line), stderr: (line: string) => warnings.push(line) };
    const cli = (args: string[]) => runCoreCommand(["deploy", "helper", ...args], { binaryName: "ppa", hooks, io });
    const request = { team: "helper", repo: "pa-platform" };
    const dry = await cli(["--dry-run", "--repo", "pa-platform"]);
    assert.equal(dry, 0, warnings.join("\n"));
    const preview = /Deployment pending: (d-[a-f0-9]{6})/.exec(stdout.join("\n"))?.[1] ?? stdout.join("\n").match(/d-[a-f0-9]{6}/)?.[0];
    assert.ok(preview);
    assert.match(readFileSync(join(getDeployPaths(preview).deployDir, "primer.md"), "utf8"), /Team: helper[\s\S]+## Evidence Routes[\s\S]+GENERAL SESSION ACTIVE/);
    assert.equal(warnings.some(line => line.includes("compatibility mode")), false);
    const fresh = await deployWithPi(request, adapter);
    assert.equal(fresh.status, "success", fresh.reason);
    assert.equal(first?.executionPlan?.rogue_one, true);
    assert.equal(first?.env.PA_ROGUE_ONE, "1");
    for (const path of [join(getDeployPaths(preview).deployDir, "primer.md"), first!.primerPath])
      assert.equal(readFileSync(path, "utf8").split("TEAM-A1").length, 2);
    writeFileSync(identity, "TEAM-A2");
    const resumed = await cli(["--resume", fresh.deploymentId!, "--repo", "pa-platform"]);
    assert.equal(resumed, 0, warnings.join("\n"));
    assert.equal(continued?.executionPlan?.rogue_one, true);
    const retained = readFileSync(continued!.primerPath, "utf8");
    assert.equal(retained.split("TEAM-A1").length, 2);
    assert.doesNotMatch(retained, /TEAM-A2/);
    const next = await deployWithPi(request, adapter);
    assert.equal(next.status, "success", next.reason);
    assert.equal(readFileSync(first!.primerPath, "utf8").split("TEAM-A2").length, 2);
  });
});

for (const failSave of [false, "throw", "short write", "malformed"]) test(`PAP-469 repeated Pi writes retain the captured body, save failure=${failSave}`, async () => {
  await withPiEnv(async root => {
    const path = join(root, "teams/builder.yaml"), identity = join(root, "teams/identity.md"), repo = join(root, "repo");
    writeFileSync(path, readFileSync(path, "utf8") + "instruction: teams/identity.md\n");
    writeFileSync(identity, "TEAM-FIRST \uFFFD");
    const original = fs.writeFileSync, attempts: string[] = [];
    let dispatch = 0;
    try {
      fs.writeFileSync = (file, data, options) => {
        if (String(file).endsWith("/primer.md")) {
          attempts.push(String(data));
          if (attempts.length === 1) {
            original(join(repo, "after-first.txt"), "drift");
            original(identity, "TEAM-SECOND");
          } else if (failSave === "throw") throw new Error("save fixture");
          else if (failSave === "malformed") return original(file, damagePrimer(String(data)), options);
          else if (failSave === "short write") return original(file, String(data).split("TEAM-FIRST")[0]!, options);
        }
        original(file, data, options);
      };
      syncBuiltinESMExports();
      const result = await deployWithPi({ team: "builder", mode: "implement" }, stubAdapter({ onSpawn: () => { dispatch++; } }));
      assert.equal(result.status, failSave ? "failed" : "success", result.reason);
      if (failSave === "short write" || failSave === "malformed") assert.match(result.reason ?? "", /saved intact/);
      assert.equal(attempts.length, 2);
      for (const text of attempts) {
        assert.equal(text.split("TEAM-FIRST").length, 2);
        assert.doesNotMatch(text, /TEAM-SECOND/);
      }
      assert.equal(dispatch, failSave ? 0 : 1);
      assert.equal(existsSync(repositoryMutationLeasePath(repo)), false);
      assert.equal(getDeploymentEvents(result.deploymentId!)[0]?.event, "started");
    } finally { fs.writeFileSync = original; syncBuiltinESMExports(); }
  });
});
