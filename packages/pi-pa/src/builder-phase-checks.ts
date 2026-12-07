import {
  inspectRetainedProcess, JsonWorkflowError, parseReviewMatrixPlan, readCanonicalWorkflowArtifact, runNativeExecutionProcess, withPreparedWorkflowLocks, workflowDigest,
  type NativeExecutionEvidence, type NativeProcessResult, type PreparedLockScope, type ProcessFingerprint, type SourceVersion,
} from "@pa-platform/pa-core";
import { readBuilderPhasePackage, readOrganizerPhasePackage, type BuilderPhasePackageSelector } from "./builder-phase-intake.js";
import { withOriginalBuilderPhaseCommit, type BuilderPhaseCommitBinding, type BuilderPhaseCommitHost } from "./builder-phase-commit.js";
import { ProjectCommandContract } from "./project-command-contract.js";

export interface BuilderPhaseChecksHost extends BuilderPhaseCommitHost {
  readonly evidence: NativeExecutionEvidence;
  /** Existing scoped worker owner. The check roster is fetched from the
   * authenticated assignment, never from the model or from a result. */
  assignment(): { readonly bindingSha256: string; readonly package: BuilderPhasePackageSelector; readonly checks: readonly string[] };
}
const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
const fail = (id: string): never => { throw new JsonWorkflowError("WORKFLOW_UNCERTAIN", id, "builder-phase-check-owner"); };

function resolveBuilderPhaseChecks(host: BuilderPhaseChecksHost) {
  const binding = structuredClone(host.authenticate()), assignment = structuredClone(host.assignment());
  const { checks, package: selector } = assignment;
  if (assignment.bindingSha256 !== hash(binding) || !Array.isArray(checks) || !checks.length || checks.length > 64
    || checks.length !== new Set(checks).size || host.evidence.store !== host.store || host.evidence.locks !== host.locks) return fail("phase-check-binding");
  const readPackage = () => binding.organizerTrace ? readOrganizerPhasePackage(selector) : readBuilderPhasePackage(selector, true);
  const approved = readPackage();
  if (approved.branch !== binding.branch || (binding.managerTrace ? binding.managerTrace.subjectSha256 !== approved.subjectSha256
    || binding.managerTrace.ordinal === 0 && approved.initialSha !== binding.startSha : approved.initialSha !== binding.startSha) || checks.some(id => !approved.scope.checks.includes(id))
    || (binding.organizerTrace && hash(checks) !== hash(approved.scope.checks))) return fail("phase-check-roster");
  const matrix = parseReviewMatrixPlan(readCanonicalWorkflowArtifact(approved.requirements.ref), approved.matrix.ref);
  if (matrix.digest !== approved.matrix.sha256) return fail("phase-check-matrix");
  const matrixRoster = checks.map(id => matrix.matrix.commands.find(command => command.id === id) ?? fail("phase-check-matrix"));
  if (matrixRoster.some(command => command.cwd !== ".")) return fail("phase-check-cwd");
  const commands = matrixRoster.map(command => command.command);
  if (new Set(commands).size !== commands.length) return fail("phase-check-roster");
  const profile = ProjectCommandContract.inspectWorktree(approved.repo, approved.repoRoot, binding.worktreeRoot, commands);
  if (!profile) return fail("phase-check-profile");
  const roster = commands.map(command => {
    const matches = profile.checks.filter(check => check.command === command);
    if (matches.length !== 1) return fail("phase-check-profile");
    return matches[0]!;
  });
  const allInputs = [...new Set(roster.flatMap(check => [...check.readPaths, ...check.prerequisites.map(input => input.path)]))];
  type Candidate = ReturnType<typeof import("./builder-phase-commit.js").readOriginalBuilderPhaseCommit>;
  const withCurrent = <T>(use: (candidate: Candidate, scope: PreparedLockScope) => T) =>
    withOriginalBuilderPhaseCommit(host, allInputs, (candidate, scope) => {
      if (hash(host.authenticate()) !== assignment.bindingSha256 || hash(host.assignment()) !== hash(assignment)
        || hash(readPackage()) !== hash(approved)) return fail("phase-check-drift");
      return use(candidate, scope);
    });
  const current = () => withCurrent(candidate => candidate);
  const first = current(), loaded = roster.map(check => profile.inputIdentity(check));
  const id = hash(["foreground-builder-checks/v1", binding.deploymentId, binding.attemptSha256]);
  const batch = { schemaVersion: "foreground-builder-check-batch/v1", assignmentSha256: hash(assignment), candidate: first,
    profileSha256: profile.sha256, checks, loadedInputs: loaded };
  return { binding, profile, approved, commands, roster, matrixRoster, first, current, withCurrent, id, batch };
}

/** One finite check batch, never a shell string or caller-authored pass. The
 * protected intent precedes all check execution; a lost or partial result does
 * not admit a second batch. This is not enabled in a public route. */
export async function checkCommittedBuilderPhaseOnce(host: BuilderPhaseChecksHost, signal?: AbortSignal) {
  const { binding, approved, profile, commands, roster, matrixRoster, first, current, id, batch } = resolveBuilderPhaseChecks(host);
  withPreparedWorkflowLocks(host.locks, scope => {
    const records = host.store.records();
    if (records.includes(`${id}.intent.json`) || records.includes(`${id}.1.json`)) return fail("phase-check-original-attempt");
    if (host.store.publish(scope, `${id}.intent.json`, batch) !== "published") return fail("phase-check-original-attempt");
  });
  const executor = ProjectCommandContract.resolve(approved.repo, approved.repoRoot, binding.worktreeRoot, commands);
  if (!executor || executor.sha256 !== profile.sha256) return fail("phase-check-profile");
  const results: SourceVersion[] = [];
  for (const [index, check] of roster.entries()) {
    const executableCheck = executor.check(check.id);
    if (!executableCheck || hash(executableCheck) !== hash(check)) return fail("phase-check-profile");
    const assertCurrent = () => {
      if (signal?.aborted || hash(current()) !== hash(first) || executor.inputIdentity(executableCheck) !== batch.loadedInputs[index]) return fail("phase-check-drift");
    };
    assertCurrent();
    const intent = host.evidence.publish("foreground-phase-check-intent", { batchSha256: hash(batch), checkId: batch.checks[index], candidateSha: first.endSha,
      committedTreeSha256: first.treeSha256, loadedInputsSha256: batch.loadedInputs[index] });
    assertCurrent();
    const process = await runNativeExecutionProcess({ evidence: host.evidence, intent, command: check.command, cwd: binding.worktreeRoot,
      timeoutSeconds: Math.min(check.timeoutSeconds, matrixRoster[index]!.timeoutSeconds),
      maximumOutputBytes: Math.min(check.maximumOutputBytes, matrixRoster[index]!.maxOutputBytes), signal,
      program: executor.program(executableCheck), env: {} });
    assertCurrent();
    // Verified groups and exact bytes only; a tail string, exit without a
    // durable frame, timeout, signal or truncated result cannot act as a pass.
    const passed = passedCheck(process);
    results.push(host.evidence.publish("foreground-phase-check-result", { intent, process, passed }));
    if (!passed) return { outcome: "failed" as const, candidateSha: first.endSha, phaseAccepted: false as const, custodyReleased: false as const };
  }
  if (hash(current()) !== hash(first) || signal?.aborted) return fail("phase-check-drift");
  withPreparedWorkflowLocks(host.locks, scope => {
    if (hash(host.store.read(`${id}.intent.json`)) !== hash(batch) || host.store.publish(scope, `${id}.1.json`,
      { schemaVersion: "foreground-builder-check-results/v1", batchSha256: hash(batch), results }) !== "published") return fail("phase-check-original-attempt");
  });
  return readOriginalBuilderPhaseChecks(host);
}

function passedCheck(process: NativeProcessResult): boolean {
  return process.exitCode === 0 && process.signal === null && process.groupSettled === true
    && process.timedOut === false && process.aborted === false && process.outputLimitExceeded === false;
}

type ResolvedChecks = ReturnType<typeof resolveBuilderPhaseChecks>;
function withVerifiedCheckReceipt<T>(host: BuilderPhaseChecksHost,
  use: (verified: ResolvedChecks, receiptSha256: string, scope: PreparedLockScope) => T): T {
  const verified = resolveBuilderPhaseChecks(host);
  const { binding, withCurrent, profile, roster, id, batch, first, commands } = verified;
  const batchSha256 = hash(batch);
  if (hash(host.store.read(`${id}.intent.json`)) !== batchSha256) return fail("phase-check-original-attempt");
  const receipt = host.store.read(`${id}.1.json`) as { schemaVersion?: string; batchSha256?: string; results?: SourceVersion[] };
  if (receipt?.schemaVersion !== "foreground-builder-check-results/v1" || receipt.batchSha256 !== batchSha256
    || !Array.isArray(receipt.results) || receipt.results.length !== batch.checks.length) return fail("phase-check-original-attempt");
  for (const [index, ref] of receipt.results.entries()) {
    const result = host.evidence.read(ref, "foreground-phase-check-result") as { intent: SourceVersion; process: NativeProcessResult; passed: boolean };
    if (result?.passed !== true || !result.process || !passedCheck(result.process)) return fail("phase-check-original-attempt");
    const intent = host.evidence.read(result.intent, "foreground-phase-check-intent");
    const expected = { batchSha256: hash(batch), checkId: batch.checks[index], candidateSha: first.endSha,
      committedTreeSha256: first.treeSha256, loadedInputsSha256: batch.loadedInputs[index] };
    const frame = host.evidence.read(result.process.frame, "process-frame") as { intent: SourceVersion; command: string; cwd: string; program: unknown;
      process?: ProcessFingerprint; groupId?: number; sessionId?: number; environment?: unknown };
    if (hash(intent) !== hash(expected) || hash(frame.intent) !== hash(result.intent) || frame.command !== commands[index] || frame.cwd !== binding.worktreeRoot || !frame.program) return fail("phase-check-original-attempt");
    // Manager acceptance requires a reaped CHECK and the pinned isolated PID
    // namespace program, not just group emptiness from an arbitrary command.
    if (binding.managerTrace && (!frame.process || !Number.isSafeInteger(frame.process.pid) || frame.process.pid < 2
      || frame.groupId !== frame.process.pid || frame.sessionId !== frame.process.pid || hash(frame.environment) !== hash({})
      || hash(frame.program) !== hash(profile.expectedProgram(roster[index]!)) || inspectRetainedProcess(frame.process) !== "dead")) return fail("manager-check-terminal-proof");
    host.evidence.blob(result.process.stdout);
    host.evidence.blob(result.process.stderr);
  }
  const receiptSha256 = workflowDigest(`${JSON.stringify(receipt)}\n`);
  return withCurrent((candidate, scope) => {
    if (hash(candidate) !== hash(first) || roster.some((check, index) => profile.inputIdentity(check) !== batch.loadedInputs[index])) {
      return fail("phase-check-drift");
    }
    if (hash(host.store.read(`${id}.intent.json`)) !== batchSha256) return fail("phase-check-original-attempt");
    host.store.read(`${id}.1.json`, receiptSha256);
    return use(verified, receiptSha256, scope);
  });
}

/** Replay only the original batch and complete native streams at the current
 * exact candidate. This does not run a check, release custody or accept a phase. */
export function readOriginalBuilderPhaseChecks(host: BuilderPhaseChecksHost) {
  return withVerifiedCheckReceipt(host, ({ first }) =>
    ({ outcome: "passed" as const, candidateSha: first.endSha, phaseAccepted: false as const, custodyReleased: false as const }));
}

/** Freeze a native handback under the original worker's locks. There are no
 * caller-supplied paths, reports, pass flags, or commands. A repeat can only
 * read/reaffirm the identical record; it cannot replay checks or Git effects. */
export function withVerifiedBuilderPhaseHandback<T>(host: BuilderPhaseChecksHost, publish: boolean,
  use: (seal: BuilderPhaseHandback, scope: PreparedLockScope) => T): T {
  return withVerifiedCheckReceipt(host, ({ binding, approved, first, batch }, receiptSha256, scope) => {
    const name = `${hash(["foreground-builder-handback/v1", binding.deploymentId, binding.attemptSha256])}.1.json`;
    const record = {
      schemaVersion: "foreground-builder-handback/v1" as const,
      deploymentId: binding.deploymentId, attemptSha256: binding.attemptSha256,
      subjectSha256: approved.subjectSha256, checkAssignmentSha256: batch.assignmentSha256,
      startSha: binding.startSha, candidateSha: first.endSha, treeSha256: first.treeSha256, changedPaths: first.paths,
      checkIds: batch.checks, checkBatchSha256: hash(batch), checkReceiptSha256: receiptSha256,
      ...(binding.organizerTrace ? { organizerTrace: binding.organizerTrace, requirements: approved.requirements, uat: approved.uat,
        loadedInputs: batch.loadedInputs, profileSha256: batch.profileSha256 } : {}),
    };
    if (publish) host.store.publish(scope, name, record);
    const recordSha256 = workflowDigest(`${JSON.stringify(record)}\n`);
    host.store.read(name, recordSha256);
    return use({ outcome: "handback-observed", recordSha256, ...record, phaseAccepted: false, custodyReleased: false }, scope);
  });
}

export type BuilderPhaseHandback = {
  readonly outcome: "handback-observed";
  readonly schemaVersion: "foreground-builder-handback/v1";
  readonly recordSha256: string;
  readonly deploymentId: string;
  readonly attemptSha256: string;
  readonly subjectSha256: string;
  readonly checkAssignmentSha256: string;
  readonly startSha: string;
  readonly candidateSha: string;
  readonly treeSha256: string;
  readonly changedPaths: readonly string[];
  readonly checkIds: readonly string[];
  readonly checkBatchSha256: string;
  readonly checkReceiptSha256: string;
  readonly organizerTrace?: NonNullable<BuilderPhaseCommitBinding["organizerTrace"]>;
  readonly requirements?: ReturnType<typeof readOrganizerPhasePackage>["requirements"];
  readonly uat?: ReturnType<typeof readOrganizerPhasePackage>["uat"];
  readonly loadedInputs?: readonly string[];
  readonly profileSha256?: string;
  readonly phaseAccepted: false;
  readonly custodyReleased: false;
};

export function observeBuilderPhaseHandback(host: BuilderPhaseChecksHost, publish = false) {
  return withVerifiedBuilderPhaseHandback(host, publish, seal => seal);
}
