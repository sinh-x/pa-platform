import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { acquireRepositoryMutationLease, acquireRepositoryTicketSlot, advanceForegroundBuilderPhaseDispatch, appendRegistryEvent, closeDb, createTicketWorkflowOwners, emitPidEvent, emitStartedEvent, getBulletinsDir, getDeployPaths, observeRetainedRepositoryTicketSlot, preparedRepositoryTicketReservationPath,
  NativeExecutionEvidence, ProtectedWorkflowStore, readProcessFingerprint, releaseRepositoryTicketSlot, transferRepositoryTicketSlot, validateDeploymentCorrelationEvidence,
  withExecutionWorktreeAdmission, withPreparedTicketCapacity, workflowDigest, type NativeProcessResult, type PreparedTicketCapacityTransaction, type SourceVersion, type WorkflowEffectOwner } from "@pa-platform/pa-core";
import { fixtureEvidence } from "../../../pa-core/src/__tests__/workflow-fixtures.js";
import { ticketOwnerFixture } from "../../../pa-core/src/__tests__/workflow-ticket-owner-fixture.js";
import { inspectBuilderFirstPhase, readOrganizerPhasePackage } from "../builder-phase-intake.js";
import { checkNativeOrganizerCandidate, commitNativeOrganizerCandidate, organizerWaves, publishNativeOrganizerReviewHead, requestNativeOrganizerReview, runNativeOrganizerMove, runNativeScopedImplementWorkers, sealNativeOrganizerCandidate } from "../native-scoped-implement-workers.js";
import type { OrganizerReviewFindings, OrganizerReviewObservation, SelectedOrganizerReviewOwner } from "../organizer-review-run.js";
import { prepareBuilderPhaseDispatchGate, readOriginalBuilderPhaseAttempt, reserveOperatorBuilderFirstPhase } from "../builder-phase-attempt.js";
import { recordPiProcessIdentity } from "../process-identity.js";
import { PiAdapter } from "../adapter.js";
import { commitBuilderPhaseOnce } from "../builder-phase-commit.js";
import { checkCommittedBuilderPhaseOnce, observeBuilderPhaseHandback, readOriginalBuilderPhaseChecks } from "../builder-phase-checks.js";
import { TreehouseClient } from "../treehouse.js";
import { registerBuilderPhaseWorker } from "../pi-extension/builder-phase-worker.js";
import registerBuilderManager from "../pi-extension/builder-manager.js";
import { createManagerDeployDir, prepareBuilderManagerLaunch } from "../builder-manager.js";
import { readManagerDispatches } from "../builder-manager-delegation.js";
import { readManagerDocuments } from "../builder-manager-ordinary.js";
import { runBuilderManagerStatus } from "../builder-manager-cli.js";
import { BuilderManagerOwner, sampleManagerActor } from "../builder-manager-owner.js";
import { handoffManagerBackgroundWorker, inspectManagerCheckout, openManagerDirectPhase, readManagerOriginalAttempt, reconcileManagerOriginal, reserveManagerBackgroundWorker, reserveManagerDelegatedPhase, reserveManagerDirectPhase } from "../builder-manager-phase.js";
import { accessBuilderPhaseFile, type BuilderPhaseWorkerHost } from "../builder-phase-worker.js";
import type { PiRuntime, PiToolDefinition } from "../pi-extension/index.js";

async function withFixture(check: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void> | void, queued = true, source = true, executable?: string, organizer = false, manager = false) {
  const f = ticketOwnerFixture(), env = process.env;
  try { await check(await prepare(f, queued, source, executable, organizer, manager)); }
  finally { closeDb(); process.env = env; f.close(); }
}
async function prepare(f: ReturnType<typeof ticketOwnerFixture>, queued: boolean, source: boolean, executable?: string, organizer = false, manager = false) {
  const canonical = join(f.root, "canonical"), checkout = join(f.root, "ticket-worktree"), config = join(f.root, "config");
  process.env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PA_|PI_|GIT_)/.test(key) || key === "PA_SQLITE_NATIVE_BINDING"));
  Object.assign(process.env, { PA_PLATFORM_CONFIG: config, PA_PLATFORM_HOME: config, PA_AI_USAGE_HOME: f.root, PA_REGISTRY_DB: join(f.root, "registry.db"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  for (const path of [canonical, config]) mkdirSync(path);
  const pin = "project-checks.json", checkInput = organizer ? "beta/final.ts" : "tracked.txt";
  const checkScript = `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(checkInput)}));\n`;
  const manifest = JSON.stringify({ schemaVersion: "project-command-contract/v1", effects: ["project-read", "isolated-temp-write"], checks: [{ id: "display-phase", executable,
    argv: ["check.cjs"], environment: {}, readPaths: [checkInput], prerequisites: [{ path: "check.cjs", sha256: workflowDigest(checkScript) }], timeoutSeconds: 5, maximumOutputBytes: 1024 }] });
  writeFileSync(join(config, "config.yaml"), JSON.stringify({ repos: { example: { path: canonical, prefix: "EX", developBranch: "develop",
    ...(executable ? { projectCommands: { manifest: pin, sha256: workflowDigest(manifest) } } : {}) } } }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["--no-optional-locks", "-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
  git(canonical, "init", "-b", "develop");
  git(canonical, "config", "user.name", "Fixture");
  git(canonical, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(canonical, "tracked.txt"), "fixture\n");
  if (executable) { writeFileSync(join(canonical, pin), manifest); writeFileSync(join(canonical, "check.cjs"), checkScript); }
  if (organizer) {
    f.bundle.route.mode = "organizer";
    f.bundle.scope.directories = ["alpha", "beta"];
    f.bundle.organizer = { schemaVersion: "pa-organizer-plan/v1", integrationId: "integration", repairCap: 0, phases: [
      { id: "initial-move", scope: "alpha", dependsOn: [], effect: { kind: "move-file/v1", source: "input.ts", destination: "moved.ts" } },
      { id: "generator", scope: "beta", dependsOn: [], effect: { kind: "typescript-barrel/v1", modules: ["input"] } },
      { id: "follow-up", scope: "alpha", dependsOn: ["initial-move"], effect: { kind: "move-file/v1", source: "moved.ts", destination: "final.ts" } },
    ], moves: [{ id: "finish-move", sourceScope: "alpha", source: "final.ts", destinationScope: "beta", destination: "final.ts", dependsOn: ["follow-up"] }] };
    for (const scope of ["alpha", "beta"]) {
      mkdirSync(join(canonical, scope)); writeFileSync(join(canonical, scope, "input.ts"), `export const ${scope} = 1;\n`);
    }
    git(canonical, "add", "--", "alpha/input.ts", "beta/input.ts");
  }
  git(canonical, "add", "--", ...(executable ? ["tracked.txt", pin, "check.cjs"] : ["tracked.txt"]));
  git(canonical, "commit", "-m", "fixture");
  const branch = f.bundle.handoff.branch, startSha = git(canonical, "rev-parse", "HEAD");
  git(canonical, "worktree", "add", "-b", branch, checkout, startSha);
  f.bundle.repository.root = canonical;
  f.bundle.handoff.baseSha = startSha;
  if (!source) f.bundle.requestedPermissions = ["artifact.publish-pair", "ticket.queue.advance"];
  if (executable || manager) f.bundle.scope.files = ["tracked.txt"];
  for (const [key, bytes] of fixtureEvidence(f.bundle, executable ? `${basename(executable)} 'check.cjs'` : undefined)) f.evidence.set(key, bytes);
  if (manager) {
    const ref = f.bundle.requirements.ref;
    const roster = { schemaVersion: "pa-builder-manager-phases/v1", phases: ["phase-one", "phase-two"].map(phaseId => ({ phaseId, paths: ["tracked.txt"], criteria: ["FR-01"], checks: ["command-01"] })) };
    const bytes = Buffer.concat([f.evidence.get(ref)!, Buffer.from(`\n\`\`\`pa-builder-manager-phases\n${JSON.stringify(roster)}\n\`\`\`\n`)]);
    f.evidence.set(ref, bytes);
    f.bundle.requirements.sha256 = workflowDigest(bytes);
  }
  f.bundle.scope.checks = [{ matrixSource: f.bundle.matrix.ref, matrixSha256: f.bundle.matrix.sha256, commandId: "command-01" }];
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
    return { status: 0, stderr: Buffer.alloc(0), stdout: Buffer.from(command === "--version" ? "v3.1.8\n" : JSON.stringify([
      { path: checkout, status: "leased", leased: true, lease_id: leaseId, lease_holder: holder },
    ])) };
  } });
  const selector = { repo: "example", ticket, runId: run.runId, decisionId: decision.decisionId, subjectSha256: run.subjectSha256,
    worktreeRoot: checkout, startSha, leaseId };
  return { ...f, canonical, checkout, git, ticketPath, selector, calls, requirements, uat, state, treehouse,
    setStatusProbe: (probe: () => void) => { onStatus = probe; }, inspect: (override: Partial<typeof selector> = {}) => inspectBuilderFirstPhase({ ...selector, ...override }, treehouse) };
}

test("Manager status is read-only and an unsupported launch cannot allocate ownership", async () => withFixture(f => {
  const stdout: string[] = [], stderr: string[] = [];
  const io = { stdout: (s: string) => { stdout.push(s); }, stderr: (s: string) => { stderr.push(s); } };
  assert.equal(runBuilderManagerStatus(["status", "--repo", "example", "--ticket", f.selector.ticket, "--json"], io), 0);
  assert.equal(JSON.parse(stdout[0]!).state, "unbound");
  assert.equal(runBuilderManagerStatus(["status", "--repo", "other", "--ticket", f.selector.ticket], io), 1);
  assert.match(stderr[0]!, /not admitted/);
  assert.equal(runBuilderManagerStatus(["status", "--repo", "example", "--repo", "other", "--ticket", f.selector.ticket], io), 1);
  assert.throws(() => prepareBuilderManagerLaunch({ team: "builder", mode: "manager", repo: "example", ticket: f.selector.ticket, background: true }, false), /not admitted/);
  assert.throws(() => readFileSync(join(f.canonical, ".git", "pa-builder-managers")), { code: "ENOENT" });
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM deployments").pluck().get(), 0);
}));

test("Manager direct uses the exact approved roster and shared capacity without touching canonical source", async () => withFixture(async f => {
  const { repo, ticket, runId, decisionId, subjectSha256 } = f.selector;
  const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
  const actor = sampleManagerActor("d-392001", "same-session", process.pid);
  mkdirSync(dirname(getDeployPaths(actor.deploymentId).deployDir), { recursive: true });
  createManagerDeployDir(actor.deploymentId);
  const owner = new BuilderManagerOwner(key);
  const { generation } = owner.acquire(actor, owner.expected(), () => {});
  const caller = { actor, owner, generation, key };
  const selector = { runId, decisionId, subjectSha256 };
  const input = { ...selector, requestId: "phase-one-attempt", phaseId: "phase-one" };
  const terminal = { assertAvailable() {}, confirm: async () => true };
  const delegated = { ...f.selector, requestId: "other-lane", assignment: { phaseId: "phase-one", paths: ["tracked.txt"], criteria: ["FR-01"], checks: ["command-01"] } };
  const index = readFileSync(join(f.canonical, ".git", "index"));
  assert.throws(() => inspectManagerCheckout(caller, { ...selector, subjectSha256: "0".repeat(64) }, f.treehouse));
  assert.deepEqual(f.calls, []); // Missing authority never reaches checkout selection.
  assert.equal(inspectManagerCheckout(caller, selector, f.treehouse).checkout.physical.worktreeRoot, f.checkout);
  assert.throws(() => reserveManagerDirectPhase(caller, { ...input, phaseId: "phase-two" }, f.treehouse), /manager-phase-order/);
  const original = reserveManagerDirectPhase(caller, input, f.treehouse);
  assert.equal(original.deploymentId, actor.deploymentId);
  assert.deepEqual(reserveManagerDirectPhase(caller, input, f.treehouse), original);
  assert.throws(() => reserveManagerDirectPhase(caller, { ...input, requestId: "another-try" }, f.treehouse), /manager-original-attempt/);
  await assert.rejects(reserveOperatorBuilderFirstPhase(delegated, "d-392002", { terminal, treehouse: f.treehouse }));
  const host = openManagerDirectPhase(caller, f.treehouse);
  assert.throws(() => accessBuilderPhaseFile(host, join(f.canonical, "tracked.txt")), /phase-worker-path/);
  const old = accessBuilderPhaseFile(host, "tracked.txt");
  accessBuilderPhaseFile(host, "tracked.txt", { expectedSha256: old.sha256, content: "same Manager write\n" });
  assert.equal(readFileSync(join(f.checkout, "tracked.txt"), "utf8"), "same Manager write\n");
  assert.equal(readFileSync(join(f.canonical, "tracked.txt"), "utf8"), "fixture\n");
  const commit = commitBuilderPhaseOnce(host);
  assert.equal(f.git(f.checkout, "rev-parse", "HEAD"), commit.endSha);
  assert.equal(f.git(f.canonical, "rev-parse", "HEAD"), f.selector.startSha);
  assert.deepEqual(readFileSync(join(f.canonical, ".git", "index")), index);
  assert.throws(() => commitBuilderPhaseOnce(host), /phase-commit-original-attempt/);
}, true, true, undefined, false, true));

test("successor reconciles one checked Manager commit and starts the next phase at that SHA", async t => {
  const fixtureNode = realpathSync(process.execPath);
  try { execFileSync("bwrap", ["--unshare-all", "--ro-bind", "/nix/store", "/nix/store", "--", fixtureNode, "--version"], { stdio: "ignore", timeout: 5000 }); }
  catch { return t.skip("bubblewrap namespace unavailable"); }
  await withFixture(async f => {
    const { repo, ticket, runId, decisionId, subjectSha256 } = f.selector;
    const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
    const a = sampleManagerActor("d-392001", "original-session", process.pid), b = sampleManagerActor("d-392002", "successor-session", process.pid);
    let stopped = false;
    const owner = new BuilderManagerOwner(key, actor => actor.deploymentId === a.deploymentId && stopped ? "dead" : "live");
    const initial = { key, owner, actor: a, generation: owner.acquire(a, owner.expected(), () => {}).generation };
    mkdirSync(dirname(getDeployPaths(a.deploymentId).deployDir), { recursive: true });
    for (const actor of [a, b]) createManagerDeployDir(actor.deploymentId);
    const input = { runId, decisionId, subjectSha256, requestId: "phase-one-attempt", phaseId: "phase-one" };
    const original = { deploymentId: a.deploymentId, requestId: input.requestId };
    reserveManagerDirectPhase(initial, input, f.treehouse);
    const host = openManagerDirectPhase(initial, f.treehouse), before = accessBuilderPhaseFile(host, "tracked.txt");
    accessBuilderPhaseFile(host, "tracked.txt", { expectedSha256: before.sha256, content: "from Manager one\n" });
    const candidate = commitBuilderPhaseOnce(host);
    assert.throws(() => reconcileManagerOriginal(initial, original, f.treehouse)); // HEAD alone cannot release a writer.
    assert.equal(readManagerOriginalAttempt(initial, original).outcome, "direct-writer-retained");
    assert.equal((await checkCommittedBuilderPhaseOnce(host)).outcome, "passed");
    stopped = true;
    const successor = { key, owner, actor: b, generation: owner.acquire(b, owner.expected(), () => {}).generation };
    const next = { ...input, requestId: "phase-two-attempt", phaseId: "phase-two" };
    assert.throws(() => reserveManagerDirectPhase(successor, next, f.treehouse)); // No acceptance from candidate + takeover alone.
    assert.throws(() => openManagerDirectPhase(initial, f.treehouse));
    const settled = reconcileManagerOriginal(successor, original, f.treehouse);
    assert.equal(settled.outcome, "accepted");
    assert.equal(settled.candidateSha, candidate.endSha);
    assert.equal(settled.custodyReleased, true);
    assert.deepEqual(reconcileManagerOriginal(successor, original, f.treehouse), settled);
    assert.deepEqual(readManagerOriginalAttempt(successor, original), settled);
    assert.equal(f.store.get(ticket)?.linkedBranches[0]?.headSha, candidate.endSha);
    const ready = reserveManagerDirectPhase(successor, next, f.treehouse);
    assert.equal(ready.outcome, "direct-writer-admitted");
    assert.equal(ready.startSha, candidate.endSha);
    assert.deepEqual(readManagerOriginalAttempt(successor, original), settled);
    assert.deepEqual(reconcileManagerOriginal(successor, original, f.treehouse), settled);
    assert.equal(f.git(f.checkout, "rev-list", "--count", `${f.selector.startSha}..HEAD`), "1");
  }, true, true, fixtureNode, false, true);
});

test("public delegation refuses before creating a retained hold without the launcher", async () => withFixture(async f => {
  const { repo, ticket, runId, decisionId, subjectSha256 } = f.selector;
  const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
  const actor = sampleManagerActor("d-392001", "same-session", process.pid);
  const owner = new BuilderManagerOwner(key), { generation } = owner.acquire(actor, owner.expected(), () => {});
  mkdirSync(join(getBulletinsDir(), "active"), { recursive: true });
  let start: (() => void) | undefined;
  const tools = new Map<string, PiToolDefinition>();
  const runtime = { on(event: string, callback: () => void) { if (event === "session_start") start = callback; },
    setActiveTools() {}, getAllTools: () => [...tools.values()], registerTool(definition: PiToolDefinition) { tools.set(definition.name, definition); } } as PiRuntime;
  registerBuilderManager(runtime, () => ({ key, actor, owner, generation }));
  start!();
  const result = await tools.get("pa_builder_manager")!.execute("fixture", { action: "delegate", runId, decisionId, subjectSha256, requestId: "delegate-one", phaseId: "phase-one" }, undefined, undefined, {});
  assert.equal(result.isError, true);
  const text = result.content[0]!.text;
  assert.match(text, /^Delegated Builder phase not started\. No new writer hold was created\./);
  for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(text.split(`${label}:`).length, 2);
  assert.ok(text.length <= 2000);
  assert.deepEqual(readManagerDispatches(owner), []);
  assert.equal(f.calls.length, 0);
  mkdirSync(dirname(getDeployPaths(actor.deploymentId).deployDir), { recursive: true });
  createManagerDeployDir(actor.deploymentId);
  assert.equal(reserveManagerDirectPhase({ key, actor, owner, generation }, { runId, decisionId, subjectSha256, requestId: "direct-after-refusal", phaseId: "phase-one" }, f.treehouse).outcome, "direct-writer-admitted");
}, true, true, undefined, false, true));

test("delegated intent is retained once, starts nothing and blocks the direct writer", async () => withFixture(async f => {
  const { repo, ticket, runId, decisionId, subjectSha256 } = f.selector;
  const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
  const actor = sampleManagerActor("d-392001", "same-session", process.pid);
  const owner = new BuilderManagerOwner(key), { generation } = owner.acquire(actor, owner.expected(), () => {});
  const caller = { actor, owner, generation, key };
  const input = { runId, decisionId, subjectSha256, requestId: "delegate-one", phaseId: "phase-one" };
  const ticketBytes = readFileSync(f.ticketPath), canonicalHead = f.git(f.canonical, "rev-parse", "HEAD");
  assert.throws(() => reserveManagerDelegatedPhase(caller, { ...input, phaseId: "phase-two" }, f.treehouse), /manager-phase-order/);
  assert.throws(() => reserveManagerDelegatedPhase(caller, { ...input, subjectSha256: "0".repeat(64) }, f.treehouse));
  const intent = reserveManagerDelegatedPhase(caller, input, f.treehouse);
  assert.equal(intent.outcome, "delegated-dispatch-retained");
  assert.equal(intent.executionAdmitted, false);
  assert.equal(intent.custodyReleased, false);
  assert.equal(intent.workerLauncher, "unavailable");
  assert.deepEqual(reserveManagerDelegatedPhase(caller, input, f.treehouse), intent);
  const retained = readManagerDispatches(owner);
  assert.equal(retained.length, 1);
  assert.equal(retained[0]!.phaseId, "phase-one");
  assert.equal(retained[0]!.startSha, f.selector.startSha);
  assert.throws(() => reserveManagerDelegatedPhase(caller, { ...input, requestId: "delegate-retry" }, f.treehouse));
  assert.throws(() => reserveManagerDirectPhase(caller, { ...input, requestId: "direct-after-delegate" }, f.treehouse), /manager-delegated-intent/);
  const attempt = { deploymentId: actor.deploymentId, requestId: input.requestId };
  assert.deepEqual(readManagerOriginalAttempt(caller, attempt), intent);
  assert.deepEqual(reconcileManagerOriginal(caller, attempt, f.treehouse), intent);
  assert.deepEqual(readFileSync(f.ticketPath), ticketBytes);
  assert.equal(f.git(f.canonical, "rev-parse", "HEAD"), canonicalHead);
  assert.equal(f.git(f.canonical, "status", "--porcelain"), "");
  assert.equal(f.git(f.checkout, "status", "--porcelain"), "");
  assert.equal(f.git(f.checkout, "rev-parse", "HEAD"), f.selector.startSha);
  assert.throws(() => observeRetainedRepositoryTicketSlot(f.canonical, ticket), /retained ordinary capacity is absent or uncertain/);
}, true, true, undefined, false, true));

test("the exact background reservation transfers the same permit only to the stopped supervisor", async () => withFixture(async f => {
  const { repo, ticket, runId, decisionId, subjectSha256 } = f.selector;
  const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
  const actor = sampleManagerActor("d-392001", "same-session", process.pid), owner = new BuilderManagerOwner(key);
  const caller = { key, actor, owner, generation: owner.acquire(actor, owner.expected(), () => {}).generation };
  const input = { runId, decisionId, subjectSha256, requestId: "delegate-one", phaseId: "phase-one" };
  const worker = "d-392002";
  assert.throws(() => reserveManagerBackgroundWorker(caller, input, worker, f.treehouse), /manager-background-original-request/);
  reserveManagerDelegatedPhase(caller, input, f.treehouse);
  assert.throws(() => reserveManagerBackgroundWorker(caller, { ...input, requestId: "different" }, worker, f.treehouse), /manager-background-original-request/);
  const slot = reserveManagerBackgroundWorker(caller, input, worker, f.treehouse);
  assert.equal(slot.deploymentId, worker);
  assert.deepEqual(slot.processFingerprint, actor.process);
  assert.throws(() => reserveManagerBackgroundWorker(caller, input, "d-392003", f.treehouse), /manager-writer-capacity/);
  const attempt = { deploymentId: actor.deploymentId, requestId: input.requestId };
  const backgroundStatus = () => {
    const status = readManagerOriginalAttempt(caller, attempt);
    assert.ok("backgroundCustody" in status);
    return status;
  };
  assert.equal(backgroundStatus().backgroundCustody, "manager-reserved");
  assert.throws(() => advanceForegroundBuilderPhaseDispatch(slot, { state: "dispatching" }, () => {}), /transition unavailable/);
  const child = spawn(process.execPath, ["-e", `process.kill(process.pid, "SIGSTOP");`], { detached: true, stdio: "ignore" });
  const exit = once(child, "exit");
  await once(child, "spawn");
  try {
    const state = () => {
      const raw = readFileSync(`/proc/${child.pid}/stat`, "utf8");
      return raw.slice(raw.lastIndexOf(")") + 2).split(" ")[0];
    };
    for (let i = 0; i < 200 && state() !== "T"; i++) await sleep(10);
    assert.equal(state(), "T");
    const supervisor = readProcessFingerprint(child.pid!)!;
    assert.throws(() => handoffManagerBackgroundWorker(caller, input, slot, { ...supervisor, startTimeTicks: "0" }, f.treehouse), /not the original stopped child/);
    assert.throws(() => handoffManagerBackgroundWorker({ ...caller, generation: "wrong" }, input, slot, supervisor, f.treehouse), /manager-background-original-request/);
    const originalUat = readFileSync(f.uat);
    writeFileSync(f.uat, "changed approval bytes\n");
    assert.throws(() => handoffManagerBackgroundWorker(caller, input, slot, supervisor, f.treehouse));
    assert.deepEqual(observeRetainedRepositoryTicketSlot(f.canonical, ticket), slot);
    assert.equal(state(), "T");
    writeFileSync(f.uat, originalUat);
    const bound = handoffManagerBackgroundWorker(caller, input, slot, supervisor, f.treehouse);
    assert.equal(bound.slotToken, slot.slotToken);
    assert.equal(bound.repositoryPermit, slot.repositoryPermit);
    assert.deepEqual(bound.foregroundPhase, slot.foregroundPhase);
    assert.deepEqual(bound.processFingerprint, supervisor);
    assert.deepEqual(handoffManagerBackgroundWorker(caller, input, slot, supervisor, f.treehouse), bound);
    assert.equal(state(), "T"); // custody never releases the start gate
    const observed = backgroundStatus();
    assert.equal(observed.backgroundCustody, "supervisor-bound");
    assert.equal(observed.executionAdmitted, false);
    assert.equal(observed.custodyReleased, false);
    assert.deepEqual(reconcileManagerOriginal(caller, attempt, f.treehouse), observed);
  } finally { child.kill("SIGKILL"); await exit; }
  assert.equal(backgroundStatus().backgroundCustody, "supervisor-bound");
  assert.throws(() => reserveManagerDirectPhase(caller, input, f.treehouse), /manager-delegated-intent/);
  assert.equal(f.git(f.checkout, "rev-parse", "HEAD"), f.selector.startSha);
}, true, true, undefined, false, true));

test("a detached background worker commits and checks once while its Manager remains available", { timeout: 40_000 }, async t => {
  const fixtureNode = realpathSync(process.execPath);
  try { execFileSync("bwrap", ["--unshare-all", "--ro-bind", "/nix/store", "/nix/store", "--", fixtureNode, "--version"], { stdio: "ignore", timeout: 5000 }); }
  catch { return t.skip("bubblewrap namespace unavailable"); }
  await withFixture(async f => {
    const { repo, ticket, runId, decisionId, subjectSha256 } = f.selector;
    const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
    const actor = sampleManagerActor("d-392001", "same-session", process.pid), owner = new BuilderManagerOwner(key);
    const caller = { key, actor, owner, generation: owner.acquire(actor, owner.expected(), () => {}).generation };
    const input = { runId, decisionId, subjectSha256, requestId: "delegate-one", phaseId: "phase-one" };
    const original = { deploymentId: actor.deploymentId, requestId: input.requestId }, workerId = "d-392004";
    const fixtureTreehouse = join(f.root, "treehouse");
    const treehouseStatus = JSON.stringify([{ path: f.checkout, status: "leased", leased: true, lease_id: f.selector.leaseId, lease_holder: `pa:${repo}:${ticket}` }]);
    writeFileSync(fixtureTreehouse, `#!/bin/sh\ncase "$*" in --version) printf 'v3.1.8\\n';; 'status --json') printf '%s\\n' '${treehouseStatus}';; *) exit 1;; esac\n`, { mode: 0o700 });
    mkdirSync(dirname(getDeployPaths(workerId).deployDir), { recursive: true });
    const dir = createManagerDeployDir(workerId);
    mkdirSync(join(dir, "builder-phase"), { mode: 0o700 });
    reserveManagerDelegatedPhase(caller, input, f.treehouse);
    const reserved = reserveManagerBackgroundWorker(caller, input, workerId, f.treehouse);
    const loader = import.meta.resolve("tsx"), background = new URL("../builder-manager-background.ts", import.meta.url).href;
    const phase = new URL("../builder-manager-phase.ts", import.meta.url).href, worker = new URL("../builder-phase-worker.ts", import.meta.url).href;
    const core = import.meta.resolve("@pa-platform/pa-core");
    const source = `
      process.kill(process.pid, 'SIGSTOP');
      const phase = await import(${JSON.stringify(phase)}), worker = await import(${JSON.stringify(worker)});
      const host = phase.openManagerBackgroundWorkerHost({ cwd: process.cwd() });
      const before = worker.accessBuilderPhaseFile(host, 'tracked.txt');
      worker.accessBuilderPhaseFile(host, 'tracked.txt', { expectedSha256: before.sha256, content: 'background checked\\n' });
      worker.builderPhaseWorkerEffects.commit(host);
      if ((await worker.builderPhaseWorkerEffects.check(host)).outcome !== 'passed') throw new Error('fixture check failed');
      worker.builderPhaseWorkerEffects.handback(host, true);
    `;
    const wrapper = `
      const p = require('node:child_process').spawn(process.execPath, ['--import', ${JSON.stringify(loader)}, '--input-type=module', '-e', ${JSON.stringify(source)}], { stdio: 'inherit' });
      p.once('exit', (code) => process.exit(code ?? 1));
    `;
    const script = `
      process.kill(process.pid, 'SIGSTOP');
      const { spawn } = await import('node:child_process');
      const { readFileSync } = await import('node:fs');
      const { readProcessFingerprint } = await import(${JSON.stringify(core)});
      const { runBoundManagerBackground } = await import(${JSON.stringify(background)});
      await runBoundManagerBackground({
        spawnWorker: (args, cwd) => {
          if (args[0] !== '--pa-builder-background-worker' || args[1] !== '--print') throw new Error('unexpected worker envelope');
          return spawn(process.execPath, ['-e', ${JSON.stringify(wrapper)}], { cwd, stdio: 'inherit' });
        },
        async awaitChild(parent) {
          for (let i = 0; i < 400; i++) {
            const candidate = Number(readFileSync('/proc/' + parent + '/task/' + parent + '/children', 'utf8').trim());
            if (candidate && /^State:\\s+T/m.test(readFileSync('/proc/' + candidate + '/status', 'utf8'))) {
              return { pid: candidate, fingerprint: readProcessFingerprint(candidate), supervisor: readProcessFingerprint(parent), release: () => process.kill(candidate, 'SIGCONT') };
            }
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          throw new Error('fixture worker never stopped');
        },
      });
    `;
    const supervisor = spawn(process.execPath, ["--import", loader, "--input-type=module", "-e", script], { cwd: f.checkout, detached: true, stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, PA_TEAM: "builder", PA_MODE: "implement", PA_PI_EXECUTION_MODE: "background", PA_DEPLOYMENT_ID: workerId, PA_DEPLOYMENT_DIR: dir,
        PA_TICKET_ID: ticket, PA_REPO_KEY: repo, PA_REPO_ROOT: f.canonical, PA_REPO: f.checkout, PA_WORKTREE_ROOT: f.checkout, PA_TREEHOUSE_BINARY: fixtureTreehouse,
        PA_PROVIDER: "fixture", PA_MODEL: "fixture" } });
    const closed = once(supervisor, "close");
    const errors: Buffer[] = [];
    supervisor.stderr!.on("data", (chunk: Buffer) => errors.push(chunk));
    try {
      await once(supervisor, "spawn");
      const pid = supervisor.pid!;
      for (let i = 0; i < 200 && !/^State:\s+T/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); i++) await sleep(10);
      const bound = handoffManagerBackgroundWorker(caller, input, reserved, readProcessFingerprint(pid)!, f.treehouse);
      assert.equal(bound.backgroundSupervisor?.pid, pid);
      assert.equal(supervisor.kill("SIGCONT"), true);
      assert.equal(caller.owner.status(actor).state, "bound-to-caller");
      assert.equal(reconcileManagerOriginal(caller, original, f.treehouse).executionAdmitted, false);
      assert.throws(() => reserveManagerDirectPhase(caller, { ...input, requestId: "competing-direct" }, f.treehouse), /manager-delegated-intent/);
      const [code, signal] = await closed;
      assert.equal(code, 0, Buffer.concat(errors).toString()); assert.equal(signal, null);
      const seen = readManagerOriginalAttempt(caller, original);
      assert.ok("workerStage" in seen);
      assert.equal(seen.workerStage, "exit-observed");
      assert.equal(seen.custodyReleased, false);
      // Neither a zero exit nor the old check receipt blesses a drifted worktree.
      const unrelated = join(f.checkout, "outside.txt");
      writeFileSync(unrelated, "unrelated work\n");
      assert.throws(() => reconcileManagerOriginal(caller, original, f.treehouse));
      assert.deepEqual(readManagerOriginalAttempt(caller, original), seen);
      rmSync(unrelated);
      const accepted = reconcileManagerOriginal(caller, original, f.treehouse);
      assert.equal(accepted.outcome, "accepted");
      assert.deepEqual(reconcileManagerOriginal(caller, original, f.treehouse), accepted);
      assert.equal(f.git(f.checkout, "rev-list", "--count", `${f.selector.startSha}..HEAD`), "1");
      assert.equal(f.git(f.canonical, "rev-parse", "HEAD"), f.selector.startSha);
      assert.equal(f.store.get(ticket)?.linkedBranches[0]?.headSha, f.git(f.checkout, "rev-parse", "HEAD"));
    } finally { if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill("SIGKILL"); await closed; }
  }, true, true, fixtureNode, false, true);
});

test("a delegated intent can follow an accepted direct phase at its original ordinal", async t => {
  const fixtureNode = realpathSync(process.execPath);
  try { execFileSync("bwrap", ["--unshare-all", "--ro-bind", "/nix/store", "/nix/store", "--", fixtureNode, "--version"], { stdio: "ignore", timeout: 5000 }); }
  catch { return t.skip("bubblewrap namespace unavailable"); }
  await withFixture(async f => {
    const { repo, ticket, runId, decisionId, subjectSha256 } = f.selector;
    const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
    const actor = sampleManagerActor("d-392001", "same-session", process.pid), owner = new BuilderManagerOwner(key);
    const caller = { key, actor, owner, generation: owner.acquire(actor, owner.expected(), () => {}).generation };
    mkdirSync(dirname(getDeployPaths(actor.deploymentId).deployDir), { recursive: true });
    createManagerDeployDir(actor.deploymentId);
    const first = { runId, decisionId, subjectSha256, requestId: "direct-one", phaseId: "phase-one" };
    reserveManagerDirectPhase(caller, first, f.treehouse);
    const host = openManagerDirectPhase(caller, f.treehouse), before = accessBuilderPhaseFile(host, "tracked.txt");
    accessBuilderPhaseFile(host, "tracked.txt", { expectedSha256: before.sha256, content: "checked direct predecessor\n" });
    const { endSha } = commitBuilderPhaseOnce(host);
    assert.equal((await checkCommittedBuilderPhaseOnce(host)).outcome, "passed");
    assert.equal(reconcileManagerOriginal(caller, { deploymentId: actor.deploymentId, requestId: first.requestId }, f.treehouse).outcome, "accepted");
    const next = { ...first, requestId: "delegate-two", phaseId: "phase-two" };
    const retained = reserveManagerDelegatedPhase(caller, next, f.treehouse);
    assert.equal(retained.startSha, endSha);
    assert.deepEqual(readManagerDispatches(owner).map(row => row.ordinal), [1]);
    assert.deepEqual(reserveManagerDelegatedPhase(caller, next, f.treehouse), retained);
    assert.equal(reserveManagerDirectPhase(caller, first, f.treehouse).outcome, "accepted");
  }, true, true, fixtureNode, false, true);
});

test("a live direct slot refuses a delegate request without touching either record", async () => withFixture(async f => {
  const { repo, ticket, runId, decisionId, subjectSha256 } = f.selector;
  const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
  const actor = sampleManagerActor("d-392001", "same-session", process.pid);
  const owner = new BuilderManagerOwner(key), { generation } = owner.acquire(actor, owner.expected(), () => {});
  const caller = { actor, owner, generation, key };
  const input = { runId, decisionId, subjectSha256, requestId: "direct-first", phaseId: "phase-one" };
  mkdirSync(dirname(getDeployPaths(actor.deploymentId).deployDir), { recursive: true });
  createManagerDeployDir(actor.deploymentId);
  reserveManagerDirectPhase(caller, input, f.treehouse);
  const slotBefore = observeRetainedRepositoryTicketSlot(f.canonical, ticket);
  assert.throws(() => reserveManagerDelegatedPhase(caller, { ...input, requestId: "delegate-second" }, f.treehouse), /manager-writer-held/);
  assert.deepEqual(observeRetainedRepositoryTicketSlot(f.canonical, ticket), slotBefore);
  assert.deepEqual(readManagerDispatches(owner), []);
}, true, true, undefined, false, true));

test("a retained delegated slot prevents Manager direct reservation", async () => withFixture(async f => {
  const { repo, ticket, runId, decisionId, subjectSha256 } = f.selector;
  const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
  const actor = sampleManagerActor("d-392001", "same-session", process.pid);
  const owner = new BuilderManagerOwner(key), { generation } = owner.acquire(actor, owner.expected(), () => {});
  const terminal = { assertAvailable() {}, confirm: async () => true };
  const request = { ...f.selector, requestId: "delegated-original", assignment: { phaseId: "phase-one", paths: ["tracked.txt"], criteria: ["FR-01"], checks: ["command-01"] } };
  assert.equal((await reserveOperatorBuilderFirstPhase(request, "d-392002", { terminal, treehouse: f.treehouse })).outcome, "reserved");
  const before = observeRetainedRepositoryTicketSlot(f.canonical, ticket);
  assert.throws(() => reserveManagerDirectPhase({ actor, owner, generation, key }, { runId, decisionId, subjectSha256, requestId: "direct-attempt", phaseId: "phase-one" }, f.treehouse), /manager-direct-writer/);
  assert.deepEqual(observeRetainedRepositoryTicketSlot(f.canonical, ticket), before);
  assert.equal(f.git(f.checkout, "status", "--porcelain"), "");
}, true, true, undefined, false, true));

test("Manager exact document readback is independent of checkout and phase permissions", async () => withFixture(f => {
  const { repo, ticket, runId, subjectSha256, decisionId } = f.selector;
  const key = { repoKey: repo, repoRoot: f.canonical, gitCommonDir: join(f.canonical, ".git"), ticket };
  const actor = sampleManagerActor("d-392001", "same-session", process.pid);
  const owner = new BuilderManagerOwner(key), { generation } = owner.acquire(actor, owner.expected(), () => {});
  const caller = { actor, owner, generation, key }, selector = { runId, subjectSha256, decisionId };
  const before = readFileSync(f.ticketPath);
  const result = readManagerDocuments(caller, selector, "requirements");
  assert.equal(result.requirements.sha256, f.bundle.requirements.sha256);
  assert.match(result.content!, /pa-builder-manager-phases/);
  assert.equal(result.executionAdmitted, false);
  assert.throws(() => readManagerDocuments(caller, { ...selector, decisionId: "wrong-decision" }));
  assert.throws(() => inspectManagerCheckout(caller, selector, f.treehouse));
  assert.equal(f.calls.length, 0);
  assert.deepEqual(readFileSync(f.ticketPath), before);
}, true, false, undefined, false, true));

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

test("PAP-353 native Organizer rereads approved scopes, waits for a prerequisite and moves only after worker settlement", {
  skip: process.env.PAP353_RUN_NAMESPACE_PILOT !== "1", timeout: 30_000,
}, async () => withFixture(async f => {
  const { repo, ticket, runId, decisionId, subjectSha256, startSha, leaseId } = f.selector;
  assert.throws(() => f.inspect(), /builder-phase-package/);
  const pair = readOrganizerPhasePackage(f.selector);
  assert.deepEqual(organizerWaves(pair.organizer).map(wave => wave.map(phase => phase.id)), [["initial-move", "generator"], ["follow-up"]]);
  const deploymentId = "d-353376", deploymentDirectory = getDeployPaths(deploymentId).deployDir;
  mkdirSync(deploymentDirectory, { recursive: true, mode: 0o700 });
  const identity = { canonicalRepoKey: repo, canonicalRepoRoot: f.canonical, ticket, deploymentId, deploymentDirectory };
  const slot = acquireRepositoryTicketSlot(identity);
  assert.equal(slot.status, "acquired");
  if (slot.status !== "acquired") throw new Error("fixture capacity missing");
  const lease = acquireRepositoryMutationLease({ ...identity, worktreeRoot: f.checkout, runtime: "pi", team: "builder", mode: "orchestrator",
    expectedGitDir: f.git(f.checkout, "rev-parse", "--absolute-git-dir"), expectedGitCommonDir: join(f.canonical, ".git") });
  assert.equal(lease.status, "acquired");
  emitStartedEvent({ deploymentId, team: "builder", mode: "orchestrator", runtime: "pi", binary: "ppa",
    repo: f.checkout, repoRoot: f.canonical, worktreeRoot: f.checkout, ticketId: ticket, builderAuthority: "orchestrator",
    treehousePath: f.checkout, treehouseLeaseId: leaseId, treehouseLeaseHolder: `pa:${repo}:${ticket}`, branchState: "materialized", branchHeadSha: startSha, branchBaseSha: startSha,
    ticketSlotId: slot.slot.slotId, repositoryPermit: slot.slot.repositoryPermit, note: `organizer/v1:${runId}:${decisionId}:${subjectSha256}` });
  emitPidEvent({ deploymentId, team: "builder", pid: process.pid });
  assert.equal(recordPiProcessIdentity(deploymentId, deploymentDirectory, process.pid), true);
  const previousCwd = process.cwd(), context = { deploymentId, repoRoot: f.canonical, worktreeRoot: f.checkout };
  process.chdir(f.checkout);
  try {
    await assert.rejects(runNativeScopedImplementWorkers(context, 1, f.treehouse), /PREDECESSOR_UNSETTLED/);
    assert.throws(() => runNativeScopedImplementWorkers({ ...context, worktreeRoot: f.canonical }, 0, f.treehouse), /CALLER_UNPROVEN/);
    assert.throws(() => runNativeOrganizerMove(context, "other-move", f.treehouse), /MOVE_NOT_APPROVED/);
    assert.throws(() => runNativeOrganizerMove(context, "finish-move", f.treehouse), /PREDECESSOR_UNSETTLED/);
    assert.throws(() => commitNativeOrganizerCandidate(context, f.treehouse), /PREDECESSOR_UNSETTLED/);
    const wave = runNativeScopedImplementWorkers(context, 0, f.treehouse);
    await assert.rejects(runNativeScopedImplementWorkers(context, 0, f.treehouse), /UNSETTLED/);
    assert.deepEqual(await wave, { replayed: false, outcomes: { alpha: "applied", beta: "applied" } });
    assert.equal(readFileSync(join(f.checkout, "beta", "index.ts"), "utf8"), "export * from './input.js';\n");
    assert.throws(() => runNativeOrganizerMove(context, "finish-move", f.treehouse), /PREDECESSOR_UNSETTLED/);
    assert.deepEqual(await runNativeScopedImplementWorkers(context, 1, f.treehouse), { replayed: false, outcomes: { alpha: "applied" } });
    assert.deepEqual(runNativeOrganizerMove(context, "finish-move", f.treehouse), { replayed: false, outcome: "applied" });
    assert.deepEqual(runNativeOrganizerMove(context, "finish-move", f.treehouse), { replayed: true, outcome: "applied" });
    assert.equal(readFileSync(join(f.checkout, "beta", "final.ts"), "utf8"), "export const alpha = 1;\n");
    assert.equal(f.git(f.checkout, "rev-parse", "HEAD"), startSha);
    assert.equal(f.git(f.checkout, "diff", "--cached", "--name-only"), "");
    // Even an assigned path staged by another actor is not this integrator's staging.
    f.git(f.checkout, "add", "--", "beta/final.ts");
    assert.throws(() => commitNativeOrganizerCandidate(context, f.treehouse), /organizer-commit-index-occupied/);
    assert.equal(f.git(f.checkout, "diff", "--cached", "--name-only"), "beta/final.ts");
    f.git(f.checkout, "restore", "--staged", "--", "beta/final.ts");
    const generated = readFileSync(join(f.checkout, "beta", "final.ts"));
    writeFileSync(join(f.checkout, "beta", "final.ts"), "an unrelated edit in an assigned path\n");
    assert.throws(() => commitNativeOrganizerCandidate(context, f.treehouse), /organizer-commit-unattributed-change/);
    assert.equal(readFileSync(join(f.checkout, "beta", "final.ts"), "utf8"), "an unrelated edit in an assigned path\n");
    writeFileSync(join(f.checkout, "beta", "final.ts"), generated);
    const candidate = commitNativeOrganizerCandidate(context, f.treehouse);
    assert.equal(f.git(f.checkout, "log", "-1", "--format=%s"), `feat(builder): integrate approved worker changes [${ticket}/integration]`);
    assert.throws(() => sealNativeOrganizerCandidate(context, true, f.treehouse), /protected persistence/);
    assert.equal((await checkNativeOrganizerCandidate(context, undefined, f.treehouse)).outcome, "passed");
    const seal = sealNativeOrganizerCandidate(context, true, f.treehouse);
    assert.equal(seal.candidateSha, candidate.endSha);
    assert.deepEqual(seal.organizerTrace?.contributors, ["initial-move", "generator", "follow-up", "finish-move"]);
    assert.equal(seal.loadedInputs?.length, 1);
    assert.deepEqual(sealNativeOrganizerCandidate(context, false, f.treehouse), seal);
    const beforeHeadPublication = f.store.get(ticket)!;
    const publication = publishNativeOrganizerReviewHead(context, f.treehouse);
    const updated = f.store.get(ticket)!;
    assert.equal(publication.candidateSha, candidate.endSha);
    assert.equal(updated.status, beforeHeadPublication.status);
    assert.deepEqual(updated.doc_refs, beforeHeadPublication.doc_refs);
    assert.equal(updated.linkedBranches?.[0]?.headSha, candidate.endSha);
    assert.equal(updated.linkedBranches?.[0]?.baseSha, startSha);
    assert.deepEqual(publishNativeOrganizerReviewHead(context, f.treehouse), publication);
    assert.deepEqual(f.store.get(ticket), updated);
    const resultPath = join(f.root, "independent-review-result.json");
    let launches = 0;
    const fixtureRole = { team: "reviewer", mode: "auto", version: "pap353-fixture-r1", readOnly: true };
    const fixtureSelection = workflowDigest(JSON.stringify(fixtureRole));
    const pairBytes = Buffer.from(JSON.stringify({ schemaVersion: "pa-organizer-runtime-selection/v1", runtime: "pa-organizer-runtime/v1",
      worker: "bounded-effects/v1", review: "reviewer/auto", repair: "paired-reservations/v1", reviewerSelectionSha256: fixtureSelection }));
    const reviewer: SelectedOrganizerReviewOwner = {
      team: "reviewer", mode: "auto", selection: () => fixtureSelection, pairBytes: () => pairBytes,
      async start(intent, reread) {
        reread(); ++launches;
        const code = `const fs = require('node:fs'), crypto = require('node:crypto');
          const intent = JSON.parse(process.argv[1]);
          const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
          if (hash(fs.readFileSync('/requirements')) !== intent.requirements.sha256 || hash(fs.readFileSync('/uat')) !== intent.uat.sha256) process.exit(2);
          if (fs.existsSync('/.git')) process.exit(2);
          const matches = fs.readFileSync('/candidate', 'utf8') === 'export const alpha = 1;\\n';
          if (!fs.readFileSync('/requirements', 'utf8').includes('Synthetic package')) process.exit(2);
          process.stdout.write(JSON.stringify({ schemaVersion: 'pa-organizer-review-findings/v1', team: 'reviewer', mode: 'auto', reviewerDeploymentId: 'd-353377',
            intentSha256: hash(process.argv[1]), candidateSha: intent.candidateSha, subjectSha256: intent.subjectSha256,
            goalObservation: 'Independent fixture compared the exact requirements and UAT bytes with the moved candidate input.',
            observations: intent.criteria.map(criterion => ({ criterion, outcome: matches ? 'matches' : 'deviates', finding: 'Fixture read the exact move output.' })) }));`;
        const result = execFileSync("bwrap", ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
          "--ro-bind", "/nix/store", "/nix/store", "--ro-bind", f.requirements, "/requirements", "--ro-bind", f.uat, "/uat",
          "--ro-bind", join(f.checkout, "beta", "final.ts"), "/candidate", "--clearenv", "--", realpathSync(process.execPath), "-e", code, JSON.stringify(intent)],
        { cwd: f.checkout, stdio: ["ignore", "pipe", "pipe"], timeout: 5_000, maxBuffer: 16_384 });
        writeFileSync(resultPath, result, { flag: "wx", mode: 0o600 });
        throw new Error("fixture Review reply lost after independent process exited");
      },
      async observe(): Promise<OrganizerReviewObservation> {
        const bytes = readFileSync(resultPath);
        return { state: "completed", findings: JSON.parse(bytes.toString("utf8")) as OrganizerReviewFindings, evidenceSha256: workflowDigest(bytes) };
      },
      verify(intent, observation) { return workflowDigest(readFileSync(resultPath)) === observation.evidenceSha256 && intent.selectionSha256 === workflowDigest(pairBytes); },
    };
    await assert.rejects(requestNativeOrganizerReview(context, { ...reviewer, selection: () => "9".repeat(64) }, f.treehouse), /ORGANIZER_REVIEW_OWNER_UNAVAILABLE/);
    assert.equal(launches, 0);
    await assert.rejects(requestNativeOrganizerReview(context, reviewer, f.treehouse), /fixture Review reply lost/);
    const review = await requestNativeOrganizerReview(context, reviewer, f.treehouse);
    assert.equal(review.outcome, "review-observed");
    if (review.outcome === "review-observed") {
      assert.equal(review.findings.candidateSha, candidate.endSha);
      assert.equal(review.findings.subjectSha256, subjectSha256);
      assert.equal(review.findings.reviewerDeploymentId, "d-353377");
      assert.deepEqual(review.findings.observations.map(row => [row.criterion, row.outcome]), [["FR-01", "matches"], ["AC-01", "matches"]]);
    }
    assert.equal(review.replayed, true);
    assert.equal(launches, 1);
    // Same HEAD is insufficient when an operand that the actual check loaded changes.
    writeFileSync(join(f.checkout, "beta", "final.ts"), "different loaded bytes\n");
    assert.equal(f.git(f.checkout, "rev-parse", "HEAD"), candidate.endSha);
    assert.throws(() => sealNativeOrganizerCandidate(context, false, f.treehouse), /phase-commit-candidate/);
    assert.throws(() => publishNativeOrganizerReviewHead(context, f.treehouse), /phase-commit-candidate/);
    await assert.rejects(requestNativeOrganizerReview(context, reviewer, f.treehouse), /phase-commit-candidate/);
    assert.equal(launches, 1);
    assert.deepEqual(f.store.get(ticket), updated);
  } finally { process.chdir(previousCwd); }
}, true, true, realpathSync(process.execPath), true));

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

test("ordinary HTML and package links cannot substitute for the exact protected pair at P0", async () => withFixture(f => {
  const ticket = JSON.parse(readFileSync(f.ticketPath, "utf8"));
  const addedAt = new Date().toISOString(), addedBy = "analyst/analyze";
  // Keep the valid fixture decision, queue and selected checkout. Only the
  // ticket links differ from the positive control.
  ticket.doc_refs = [
    { path: "deployments/d-aabbcc/artifacts/reports/final.html", type: "attachment", primary: false, addedAt, addedBy },
    { path: "deployments/d-aabbcc/artifacts/plans/exact/analysis-package.json", type: "attachment", primary: false, addedAt, addedBy, ordinaryArtifact: { sha256: "a".repeat(64) } },
  ];
  writeFileSync(f.ticketPath, JSON.stringify(ticket));
  assert.throws(() => f.inspect(), /builder-phase-pair-links/);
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

const assignment = Object.freeze({ phaseId: "phase-one", paths: ["src/a.ts"], criteria: ["AC-01"], checks: ["command-01"] });
const approvingTerminal = { assertAvailable() {}, confirm: async () => true };

test("different request IDs arriving at the same capacity owner cannot reserve two phase writers", async () => withFixture(async f => {
  let arrivals = 0;
  let unblock!: () => void;
  const waiting = new Promise<void>(resolve => { unblock = resolve; });
  const terminal = { assertAvailable() {}, async confirm() { if (++arrivals === 2) unblock(); await waiting; return true; } };
  const request = { ...f.selector, assignment, requestId: "original" };
  const effects = await Promise.all([
    reserveOperatorBuilderFirstPhase(request, "d-000001", { terminal, treehouse: f.treehouse }),
    reserveOperatorBuilderFirstPhase({ ...request, requestId: "contending" }, "d-000002", { terminal, treehouse: f.treehouse }),
  ]);
  assert.equal(arrivals, 2);
  assert.deepEqual(effects.map(e => e.outcome).sort(), ["blocked", "reserved"]);
  assert.ok(effects.every(e => e.executionAdmitted === false));
  const winner = effects.find(e => e.outcome === "reserved")!;
  const slot = observeRetainedRepositoryTicketSlot(f.canonical, f.selector.ticket);
  assert.equal(slot.deploymentId, winner.deploymentId);
  assert.equal(slot.foregroundPhase?.requestId, winner.requestId);
  // Simulate response loss: a fresh read does not reenter confirmation, reserve
  // capacity or admit another process, and cannot reinterpret the loser's ID.
  const lookup = { repo: f.selector.repo, ticket: f.selector.ticket, requestId: winner.requestId, deploymentId: winner.deploymentId };
  const beforeRead = readOriginalBuilderPhaseAttempt(lookup);
  assert.equal(beforeRead.outcome, "reservation-observed");
  assert.deepEqual(readOriginalBuilderPhaseAttempt(lookup), beforeRead);
  assert.equal(readOriginalBuilderPhaseAttempt({ ...lookup, requestId: "unrelated" }).outcome, "unknown");
  assert.equal(acquireRepositoryTicketSlot({ ...slot, deploymentId: "d-000003", deploymentDirectory: getDeployPaths("d-000003").deployDir }).status, "rejected");
  assert.equal(releaseRepositoryTicketSlot(slot).status, "invalid-evidence");
  assert.equal(transferRepositoryTicketSlot({ ...slot, nextProcessFingerprint: readProcessFingerprint(process.pid)! }).status, "invalid-evidence");
  assert.equal((f.db.prepare("SELECT count(*) AS n FROM deployments").get() as { n: number }).n, 0);
  assert.equal(f.git(f.checkout, "rev-parse", "HEAD"), f.selector.startSha);
}));

test("only a fresh exact operator selection within the approved package can reserve capacity", async () => withFixture(async f => {
  const request = { ...f.selector, assignment, requestId: "operator" };
  const ports = { terminal: approvingTerminal, treehouse: f.treehouse };
  const reserve = (patch: Partial<typeof assignment>) => reserveOperatorBuilderFirstPhase({ ...request, assignment: { ...assignment, ...patch } }, "d-000001", ports);
  await assert.rejects(reserve({ paths: ["../outside"] }), /builder-phase-assignment/);
  await assert.rejects(reserve({ paths: ["src/not-approved.ts"] }), /builder-phase-approved-scope/);
  await assert.rejects(reserve({ checks: ["arbitrary-command"] }), /builder-phase-approved-scope/);
  await assert.rejects(reserve({ criteria: ["AC-99"] }), /builder-phase-approved-scope/);
  await assert.rejects(reserveOperatorBuilderFirstPhase(request, "d-000001", { ...ports,
    terminal: { ...approvingTerminal, assertAvailable() { throw Error("fixture: unmanaged operator unavailable"); } } }), /fixture: unmanaged operator unavailable/);
  const canceled = await reserveOperatorBuilderFirstPhase(request, "d-000001", { ...ports, terminal: { ...approvingTerminal, confirm: async () => false } });
  assert.equal(canceled.outcome, "cancelled");
  const read = () => readOriginalBuilderPhaseAttempt({ ...request, deploymentId: "d-000001" });
  assert.equal(read().outcome, "unknown");
  let changed = false;
  await assert.rejects(reserveOperatorBuilderFirstPhase(request, "d-000001", { ...ports, terminal: { ...approvingTerminal, async confirm() {
    changed = true;
    writeFileSync(f.uat, "changed during confirmation");
    return true;
  } } }), /WORKFLOW_SOURCE/);
  assert.equal(changed, true);
  assert.equal(read().outcome, "unknown");
}));

test("publication and queue permission alone cannot reserve phase writer capacity", async () => withFixture(async f => {
  assert.equal(f.inspect().executionAdmitted, false);
  f.calls.length = 0;
  await assert.rejects(reserveOperatorBuilderFirstPhase({ ...f.selector, assignment, requestId: "operator" }, "d-000001",
    { terminal: approvingTerminal, treehouse: f.treehouse }), /WORKFLOW_AUTHORITY/);
  assert.deepEqual(f.calls, []);
}, true, false));

async function reserveForDispatch(f: Awaited<ReturnType<typeof prepare>>) {
  const request = { ...f.selector, assignment: { ...assignment, paths: f.bundle.scope.files }, requestId: "operator" }, deploymentId = "d-000001";
  assert.equal((await reserveOperatorBuilderFirstPhase(request, deploymentId, { terminal: approvingTerminal, treehouse: f.treehouse })).outcome, "reserved");
  const gate = prepareBuilderPhaseDispatchGate(request, deploymentId, f.treehouse);
  const { slotId, repositoryPermit, deploymentDirectory } = observeRetainedRepositoryTicketSlot(f.canonical, f.selector.ticket);
  mkdirSync(deploymentDirectory, { recursive: true, mode: 0o700 });
  const binding = { deployment_id: deploymentId, team: "builder", mode: "implement", runtime: "pi" as const, binary: "ppa", builder_authority: "foreground-phase" as const,
    ticket_id: request.ticket, repo_root: f.canonical, repo: f.checkout, worktree_root: f.checkout,
    treehouse_path: f.checkout, treehouse_lease_id: request.leaseId, treehouse_lease_holder: `pa:${request.repo}:${request.ticket}`,
    branch_state: "materialized" as const, branch_base_sha: request.startSha, branch_head_sha: request.startSha,
    ticket_slot_id: slotId, repository_permit: repositoryPermit };
  const read = () => readOriginalBuilderPhaseAttempt({ ...request, deploymentId });
  return { request, gate, read, binding, deploymentDirectory,
    start: (note = gate.note) => appendRegistryEvent({ ...binding, event: "started", timestamp: new Date().toISOString(), note }) };
}

test("selected gate binds the real stopped worker process and retains exit without inferring release", async () => withFixture(async f => {
  const { gate, read, start, binding, deploymentDirectory, request } = await reserveForDispatch(f);
  assert.equal(read().dispatch, "not-requested");
  assert.throws(() => gate.beforeSpawn());
  start();
  assert.throws(() => gate.beforeSpawn());
  gate.publishWorkerDescriptor();
  assert.equal(gate.beforeSpawn(), undefined);
  assert.equal(read().dispatch, "dispatching");
  assert.equal(read().runtimeRelease, "unproven");
  assert.throws(() => gate.beforeSpawn(), /dispatch transition/);
  assert.throws(() => prepareBuilderPhaseDispatchGate(request, gate.deploymentId, f.treehouse), /builder-phase-dispatch/);
  const fixtureTreehouse = join(f.root, "treehouse");
  const treehouseStatus = JSON.stringify([{ path: f.checkout, status: "leased", leased: true,
    lease_id: binding.treehouse_lease_id, lease_holder: binding.treehouse_lease_holder }]);
  writeFileSync(fixtureTreehouse, `#!/bin/sh\ncase "$*" in --version) printf 'v3.1.8\\n';; 'status --json') printf '%s\\n' '${treehouseStatus}';; *) exit 1;; esac\n`, { mode: 0o700 });
  const workerModule = new URL("../builder-phase-worker.ts", import.meta.url).href;
  const loader = import.meta.resolve("tsx");
  const childScript = `
    process.kill(process.pid, 'SIGSTOP');
    try {
      const worker = await import(${JSON.stringify(workerModule)});
      const host = worker.openNativeBuilderPhaseWorker({ cwd: process.cwd() });
      const scope = host.description();
      const existing = worker.accessBuilderPhaseFile(host, scope.paths[0]);
      worker.accessBuilderPhaseFile(host, scope.paths[0], { expectedSha256: existing.sha256, content: 'written by the bound process\\n' });
      const commit = worker.builderPhaseWorkerEffects.commit(host);
      process.send({ phase: scope.phaseId, endSha: commit.endSha });
    } catch (error) { process.send({ error: error.gateId ?? error.stack }); }
    setInterval(()=>{},1000);
  `;
  const supervisor = spawn(process.execPath, ["-e", `
    const child = require('node:child_process').spawn(process.execPath, ['--import', ${JSON.stringify(loader)}, '--input-type=module', '-e', ${JSON.stringify(childScript)}],
      { cwd: ${JSON.stringify(f.checkout)}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    child.once('spawn', () => process.send(child.pid));
    child.on('message', value => process.send(value));
    child.once('close', () => process.disconnect());
    process.once('disconnect', () => child.kill('SIGKILL'));
  `], { env: { ...process.env, PA_DEPLOYMENT_ID: binding.deployment_id, PA_DEPLOYMENT_DIR: deploymentDirectory,
    PA_TEAM: "builder", PA_MODE: "implement", PA_TICKET_ID: binding.ticket_id, PA_PI_EXECUTION_MODE: "foreground", PA_REPO: f.checkout,
    PA_WORKTREE_ROOT: f.checkout, PA_TREEHOUSE_BINARY: fixtureTreehouse }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const closed = once(supervisor, "close");
  let pid: number | undefined;
  try {
    [pid] = await once(supervisor, "message");
    const fp = readProcessFingerprint(pid!)!, parent = readProcessFingerprint(supervisor.pid!)!;
    for (let i = 0; i < 200 && !/^State:\s+T/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); i++) await sleep(5);
    assert.throws(() => gate.bindStoppedChild(fp, parent), /builder-phase-child/);
    assert.equal(recordPiProcessIdentity(gate.deploymentId, deploymentDirectory, fp.pid), true);
    appendRegistryEvent({ ...binding, event: "pid", timestamp: new Date().toISOString(), pid: fp.pid });
    writeFileSync(join(f.checkout, "tracked.txt"), "changed while child is stopped\n");
    assert.throws(() => gate.bindStoppedChild(fp, parent), /builder-phase-checkout/);
    assert.equal(read().dispatch, "dispatching");
    writeFileSync(join(f.checkout, "tracked.txt"), "fixture\n");
    assert.equal(gate.bindStoppedChild(fp, parent), undefined);
    assert.equal(read().dispatch, "child-bound");
    assert.equal(read().runtimeRelease, "unproven");
    assert.throws(() => gate.bindStoppedChild(fp, parent), /dispatch transition/);
    assert.throws(() => gate.observeSelectedExit(0)); // a live child is not closure
    assert.equal(read().dispatch, "child-bound");
    const reply = once(supervisor, "message", { signal: AbortSignal.timeout(10_000) });
    process.kill(pid!, "SIGCONT");
    const result = (await reply)[0];
    assert.deepEqual(result, { phase: "phase-one", endSha: f.git(f.checkout, "rev-parse", "HEAD") });
  } finally {
    if (pid) process.kill(pid, "SIGKILL");
    else if (supervisor.connected) supervisor.disconnect();
    await closed;
  }
  const [exitCode, signal] = await closed;
  assert.equal(signal, null);
  assert.equal(gate.observeSelectedExit(exitCode), undefined);
  assert.equal(read().dispatch, "exit-observed");
  assert.equal(read().observedSupervisorExitCode, exitCode);
  assert.equal(read().runtimeRelease, "unproven");
  assert.throws(() => gate.observeSelectedExit(exitCode), /builder-phase-exit/);
  assert.equal(read().executionAdmitted, false);
  assert.equal(f.git(f.checkout, "rev-parse", "HEAD^"), f.selector.startSha);
  assert.equal(f.git(f.checkout, "show", "HEAD:tracked.txt"), "written by the bound process");
  assert.equal(f.git(f.canonical, "rev-parse", "HEAD"), f.selector.startSha);
}, true, true, realpathSync(process.execPath)));

test("selected phase worker exposes only its scoped tool and never the interactive shell or session switch", () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const selections: string[][] = [];
  const runtime = { on: (event: string, cb: (...args: unknown[]) => unknown) => handlers.set(event, cb),
    setActiveTools: (names: string[]) => selections.push(names), registerTool() {} } as PiRuntime;
  let authenticated = false;
  registerBuilderPhaseWorker(runtime, () => {
    if (!authenticated) throw new Error("no worker binding");
    return { description: () => ({ phaseId: "phase-one", paths: [], checks: [] }) } as BuilderPhaseWorkerHost;
  });
  handlers.get("session_start")?.({}, {});
  assert.deepEqual(selections, [[]]);
  assert.equal((handlers.get("tool_call")?.({ toolName: "pa_builder_phase" }) as { block: boolean }).block, true);
  authenticated = true;
  handlers.get("session_start")?.({}, {});
  assert.deepEqual(selections.at(-1), ["pa_builder_phase"]);
  assert.equal((handlers.get("tool_call")?.({ toolName: "bash" }) as { block: boolean }).block, true);
  assert.equal((handlers.get("user_bash")?.({ command: "echo should-not-run" }) as { result: { exitCode: number } }).result.exitCode, 1);
  assert.deepEqual(handlers.get("session_before_switch")?.({}), { cancel: true });
  assert.deepEqual(handlers.get("session_before_fork")?.({}), { cancel: true });
  handlers.get("session_shutdown")?.({}, {});
  assert.equal((handlers.get("tool_call")?.({ toolName: "pa_builder_phase" }) as { block: boolean }).block, true);
});

test("wrong launch identity, changed inputs and fallback Pi cannot cross the phase dispatch gate", async () => withFixture(async f => {
  const { gate, read, start } = await reserveForDispatch(f);
  assert.throws(() => validateDeploymentCorrelationEvidence({ builderAuthority: "foreground-phase" }), /native launcher/);
  assert.throws(() => start("ordinary-native-launch"), /foreground phase start/);
  start(`foreground-builder-phase/v1:${"a".repeat(64)}`);
  assert.throws(() => gate.beforeSpawn(), /builder-phase-registry/);
  assert.equal(read().dispatch, "not-requested");
  writeFileSync(f.uat, "changed after reservation\n");
  assert.throws(() => gate.beforeSpawn(), /WORKFLOW_SOURCE/);
  assert.equal(read().dispatch, "not-requested");
  let runner = 0;
  const adapter = new PiAdapter({ runCommand: async () => { runner++; throw Error("unexpected fixture spawn"); } });
  adapter.registerBuilderPhaseDispatch(gate);
  const result = await adapter.spawn({ deployId: gate.deploymentId, mode: "foreground", primerPath: join(f.root, "absent-primer.md") });
  assert.equal(result.exitCode, 1);
  assert.match(result.errorMessage ?? "", /^Builder phase worker did not start\.\n/);
  assert.match(result.errorMessage ?? "", /System Pi cannot provide the private host proof required to start the Manager or its worker/);
  assert.equal(runner, 0);
  assert.equal(read().dispatch, "not-requested");
}));

function checkFixture(f: Awaited<ReturnType<typeof prepare>>) {
  const path = join(f.root, "phase-evidence"); mkdirSync(path, { mode: 0o700 });
  const store = new ProtectedWorkflowStore(path);
  const [gitDir, gitCommonDir] = f.git(f.checkout, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").split("\n") as [string, string];
  const binding = { deploymentId: "d-000001", attemptSha256: "b".repeat(64), worktreeRoot: f.checkout, gitDir, gitCommonDir,
    branch: f.bundle.handoff.branch, startSha: f.selector.startSha, paths: ["tracked.txt"] };
  let capacity: PreparedTicketCapacityTransaction | undefined;
  const locks = { repository: <T>(fn: () => T) => withPreparedTicketCapacity({ canonicalRepoKey: "example", canonicalRepoRoot: f.canonical }, tx => {
    capacity = tx; try { return fn(); } finally { capacity = undefined; }
  }), worktree: <T>(fn: () => T) => withExecutionWorktreeAdmission(f.canonical, f.checkout, capacity!, fn) };
  const evidence = new NativeExecutionEvidence(store, path, locks);
  const host = { store, locks, evidence, authenticate: () => binding,
    assignment: () => ({ bindingSha256: workflowDigest(JSON.stringify(binding)), package: f.selector, checks: ["command-01"] }) };
  return host;
}

const fixtureNode = realpathSync(process.execPath);
test("one sandboxed check batch and one exact handback survive a lost reply without replay", async t => {
  // This source fixture is separately portable; it cannot substitute an
  // unsandboxed launch where the supported installed namespace is unavailable.
  if (!fixtureNode.startsWith("/nix/store/")) return t.skip("Nix-installed Node is required by the native command sandbox");
  try { execFileSync("bwrap", ["--unshare-all", "--ro-bind", "/nix/store", "/nix/store", "--", fixtureNode, "--version"], { stdio: "ignore", timeout: 5000 }); }
  catch { return t.skip("bubblewrap namespace unavailable"); }
  await withFixture(async f => {
    const host = checkFixture(f);
    writeFileSync(join(f.checkout, "tracked.txt"), "committed B\n");
    const commit = commitBuilderPhaseOnce(host);
    const afterCommit = host.store.records();
    assert.throws(() => observeBuilderPhaseHandback(host, true));
    assert.deepEqual(host.store.records(), afterCommit);
    const noRoster = { ...host, assignment: () => ({ ...host.assignment(), checks: ["not-approved"] }) };
    await assert.rejects(checkCommittedBuilderPhaseOnce(noRoster), /phase-check-roster/);
    const checked = await checkCommittedBuilderPhaseOnce(host);
    assert.deepEqual(checked, { outcome: "passed", candidateSha: commit.endSha, phaseAccepted: false, custodyReleased: false });
    const records = host.store.records();
    const receipt = records.map(name => host.store.read(name)).find(record => (record as { schemaVersion?: string }).schemaVersion === "foreground-builder-check-results/v1") as { results: SourceVersion[] };
    const evidence = host.evidence.read(receipt.results[0]!, "foreground-phase-check-result") as { process: NativeProcessResult };
    assert.equal(host.evidence.blob(evidence.process.stdout).toString("utf8"), "committed B\n");
    assert.equal(evidence.process.groupSettled, true);
    assert.deepEqual(readOriginalBuilderPhaseChecks(host), checked);
    assert.throws(() => observeBuilderPhaseHandback(host)); // read cannot publish
    assert.deepEqual(host.store.records(), records);
    let start: (() => void) | undefined, tool: PiToolDefinition | undefined;
    const runtime = { on(event: string, callback: () => void) { if (event === "session_start") start = callback; },
      setActiveTools() {}, registerTool(definition: PiToolDefinition) { tool = definition; } } as PiRuntime;
    registerBuilderPhaseWorker(runtime, () => ({ ...host, description: () => ({ phaseId: "phase-one", paths: host.authenticate().paths, checks: host.assignment().checks }) }));
    start!();
    const call = (action: string) => tool!.execute("fixture", { action }, undefined, undefined, {});
    assert.equal((await call("handback")).isError, undefined); // discard the body
    const [handbackName, ...extra] = host.store.records().filter(name => !records.includes(name));
    assert.ok(handbackName);
    assert.deepEqual(extra, []);
    const handback = observeBuilderPhaseHandback(host);
    assert.deepEqual(JSON.parse((await call("read-handback")).content[0]!.text), handback);
    assert.deepEqual(handback, observeBuilderPhaseHandback(host, true));
    const { recordSha256, outcome, phaseAccepted, custodyReleased, ...frozen } = handback;
    assert.equal(outcome, "handback-observed");
    assert.equal(phaseAccepted, false);
    assert.equal(custodyReleased, false);
    assert.equal(frozen.startSha, f.selector.startSha);
    assert.equal(frozen.subjectSha256, f.selector.subjectSha256);
    assert.equal(frozen.candidateSha, commit.endSha);
    assert.equal(frozen.treeSha256, commit.treeSha256);
    assert.deepEqual(frozen.changedPaths, commit.paths);
    assert.deepEqual(frozen.checkIds, ["command-01"]);
    assert.equal(frozen.checkReceiptSha256, workflowDigest(`${JSON.stringify(receipt)}\n`));
    assert.deepEqual(host.store.read(handbackName, recordSha256), frozen);
    const { evidence: { root } } = host;
    const handbackPath = join(root, handbackName), originalBytes = readFileSync(handbackPath);
    assert.equal(recordSha256, workflowDigest(originalBytes));
    const conflicting = JSON.stringify(frozen, null, 2); // same JSON, different saved bytes
    writeFileSync(handbackPath, conflicting); // corrupt the isolated retained result
    assert.throws(() => observeBuilderPhaseHandback(host));
    assert.throws(() => observeBuilderPhaseHandback(host, true));
    assert.equal(readFileSync(handbackPath, "utf8"), conflicting);
    writeFileSync(handbackPath, originalBytes);
    await assert.rejects(checkCommittedBuilderPhaseOnce(host), /phase-check-original-attempt/);
    assert.deepEqual(host.store.records().filter(name => name !== handbackName), records);
    writeFileSync(join(f.checkout, "tracked.txt"), "late drift\n");
    assert.throws(() => readOriginalBuilderPhaseChecks(host), /phase-commit-candidate/);
    assert.throws(() => observeBuilderPhaseHandback(host), /phase-commit-candidate/);
    writeFileSync(join(f.checkout, "tracked.txt"), "committed B\n");
    rmSync(join(root, evidence.process.stdout.name));
    assert.throws(() => readOriginalBuilderPhaseChecks(host));
    assert.throws(() => observeBuilderPhaseHandback(host));
    assert.throws(() => observeBuilderPhaseHandback(host, true));
    assert.deepEqual(readFileSync(handbackPath), originalBytes);
    await assert.rejects(checkCommittedBuilderPhaseOnce(host), /phase-check-original-attempt/);
    assert.equal(f.git(f.checkout, "rev-parse", "HEAD"), commit.endSha);
  }, true, true, fixtureNode);
});
