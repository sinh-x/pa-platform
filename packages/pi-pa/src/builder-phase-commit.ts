import { execFileSync } from "node:child_process";
import { TextDecoder } from "node:util";
import { captureNativeScope } from "./execution-native.js";
import {
  assertLocalGitIndexMatchesWorking, assertRepositoryGitIdentity, assertSupportedGitMetadataRead, assertSupportedLocalGitEffects,
  captureRepositoryGitSnapshot, JsonWorkflowError, LOCAL_GIT_CONTROL_FLAGS, localGitIndexFingerprint, localGitTreeFingerprint,
  trustedNativeExecutable, withPreparedWorkflowLocks, workflowDigest,
  type OrganizerPlan, type PreparedLockOwners, type PreparedLockScope, type ProtectedWorkflowStore,
} from "@pa-platform/pa-core";

/** Internal scoped-worker contract from the live owner, not a tool/CLI schema.
 * This primitive has no launcher and cannot grant authority to a process. */
export interface BuilderPhaseCommitBinding {
  readonly deploymentId: string;
  readonly attemptSha256: string;
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly branch: string;
  readonly startSha: string;
  readonly paths: readonly string[];
  /** Set only by the native sequential Manager host after validating accepted lineage. */
  readonly managerTrace?: { readonly phaseId: string; readonly ordinal: number; readonly subjectSha256: string };
  readonly organizerTrace?: { readonly ticket: string; readonly integrationId: string; readonly contributors: readonly string[] };
}
export interface BuilderPhaseCommitHost {
  readonly store: ProtectedWorkflowStore;
  readonly locks: PreparedLockOwners;
  /** Recheck live phase child, assignment, approvals and exclusive source
   * custody under the actual capacity/worktree owners. No report is authority. */
  authenticate(): BuilderPhaseCommitBinding;
  organizerPlan?(): OrganizerPlan;
}
const gitSha = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const fail = (gate: string): never => { throw new JsonWorkflowError("WORKFLOW_UNCERTAIN", gate, "builder-phase-owner"); };
const digest = (value: unknown) => workflowDigest(JSON.stringify(value));

function git(args: readonly string[], cwd: string): Buffer {
  const env: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" };
  for (const name of ["PATH", "HOME", "XDG_CONFIG_HOME", "LANG", "LC_ALL", "TZ", "USER", "LOGNAME"]) if (process.env[name] !== undefined) env[name] = process.env[name];
  return execFileSync(trustedNativeExecutable("git"), ["--no-optional-locks", ...LOCAL_GIT_CONTROL_FLAGS, ...args], { cwd, env, timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
function changedPaths(raw: Uint8Array): string[] {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  if (!text.endsWith("\0")) return fail("phase-commit-empty-or-unreadable");
  const paths = text.slice(0, -1).split("\0").sort();
  if (paths.some(path => !path) || new Set(paths).size !== paths.length) return fail("phase-commit-paths");
  return paths;
}
function bindingOf(host: BuilderPhaseCommitHost): BuilderPhaseCommitBinding {
  const input = structuredClone(host.authenticate());
  if (!/^d-[a-f0-9]{6}$/.test(input.deploymentId) || !sha256.test(input.attemptSha256) || !gitSha.test(input.startSha)
    || !Array.isArray(input.paths) || input.paths.length < 1 || input.paths.length > 64 || new Set(input.paths).size !== input.paths.length
    || input.paths.some(path => typeof path !== "string" || path.length > 240 || path.split("/").some(part =>
      !/^(?:[a-zA-Z0-9_@-]|\.(?!\.?$))[a-zA-Z0-9._@+-]*$/.test(part) || part.toLowerCase() === ".git"))) return fail("phase-commit-binding");
  if (input.managerTrace && (input.organizerTrace || !/^[a-z][a-z0-9.-]{0,127}$/.test(input.managerTrace.phaseId)
    || !Number.isSafeInteger(input.managerTrace.ordinal) || input.managerTrace.ordinal < 0 || input.managerTrace.ordinal >= 32
    || !sha256.test(input.managerTrace.subjectSha256))) return fail("manager-commit-trace");
  if (input.organizerTrace) {
    const { ticket, integrationId, contributors } = input.organizerTrace;
    const id = /^[a-z0-9][a-z0-9-]{0,63}$/;
    if (!/^[A-Z][A-Z0-9]*-[0-9]+$/.test(ticket) || !id.test(integrationId) || !input.branch.startsWith(`feature/${ticket}-`)
      || !contributors.length || contributors.length > 48 || new Set(contributors).size !== contributors.length
      || contributors.some(phase => !id.test(phase) || phase === integrationId)) return fail("organizer-commit-trace");
  }
  assertRepositoryGitIdentity(input.worktreeRoot, input.gitDir, input.gitCommonDir);
  if (input.gitDir === input.gitCommonDir) return fail("phase-commit-linked-worktree");
  return Object.freeze({ ...input, paths: Object.freeze(input.paths) });
}
const recordId = (binding: BuilderPhaseCommitBinding) => digest(["foreground-builder-commit/v1", binding.deploymentId, binding.attemptSha256]);
function commitSubject(binding: BuilderPhaseCommitBinding): string {
  const trace = binding.organizerTrace;
  return trace ? `feat(builder): integrate approved worker changes [${trace.ticket}/${trace.integrationId}]`
    : `Complete Builder phase (${binding.deploymentId})`;
}
/** Worker file edits stop as soon as staging/commit might have started. */
export function assertBuilderPhaseCommitNotStarted(host: BuilderPhaseCommitHost, binding: BuilderPhaseCommitBinding): void {
  if (host.store.records().some(name => name.startsWith(`${recordId(binding)}.`))) fail("phase-commit-original-attempt");
}

function snapshot(binding: BuilderPhaseCommitBinding) {
  assertRepositoryGitIdentity(binding.worktreeRoot, binding.gitDir, binding.gitCommonDir);
  assertSupportedGitMetadataRead(binding.worktreeRoot, git);
  const statusGit = binding.organizerTrace ? (args: readonly string[], cwd: string) =>
    git(args[0] === "status" ? ["status", "--no-renames", ...args.slice(1)] : args, cwd) : git;
  const current = captureRepositoryGitSnapshot(binding.worktreeRoot, statusGit);
  if (current.branch !== binding.branch || current.statusPorcelainV2Base64 === undefined || !current.digestSha256 || !current.statusEntries) return fail("phase-commit-checkout");
  return current;
}

/** Read only. A candidate must be one direct child of A on the exact clean
 * checkout, and the staged tree and changed paths must match the intent. */
function exactCandidate(binding: BuilderPhaseCommitBinding, intent: CommitIntent) {
  const cwd = binding.worktreeRoot, current = snapshot(binding), endSha = current.head;
  if (current.dirty || current.statusPorcelainV2Base64 !== "" || endSha === binding.startSha || !gitSha.test(endSha)) return fail("phase-commit-candidate");
  const ancestry = git(["rev-list", "--parents", "-n", "1", endSha], cwd).toString("ascii").trim();
  const paths = changedPaths(git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", binding.startSha, endSha, "--"], cwd));
  if (ancestry !== `${endSha} ${binding.startSha}` || digest(paths) !== digest(intent.paths)
    || localGitTreeFingerprint(cwd, git, endSha) !== intent.indexSha256 || localGitIndexFingerprint(cwd, git) !== intent.indexSha256) return fail("phase-commit-candidate");
  if (binding.organizerTrace && git(["show", "-s", "--format=%s", endSha, "--"], cwd).toString("utf8") !== `${commitSubject(binding)}\n`) return fail("organizer-commit-trace");
  assertLocalGitIndexMatchesWorking(cwd, git, paths);
  if (digest(snapshot(binding)) !== digest(current)) return fail("phase-commit-candidate-drift");
  return { endSha, treeSha256: intent.indexSha256, paths };
}
interface CommitIntent { schemaVersion: "foreground-builder-commit-intent/v1"; bindingSha256: string; indexSha256: string; paths: string[] }

type PlannedEntry = { readonly sha256: string; readonly executable: boolean } | null;
function committedEntry(cwd: string, sha: string, path: string): PlannedEntry {
  const row = git(["ls-tree", "-z", "--full-tree", sha, "--", path], cwd).toString("utf8");
  if (!row) return null;
  const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(row);
  if (match?.[3] !== path || match[0] !== row) return fail("organizer-commit-nonregular-input");
  return { sha256: workflowDigest(git(["cat-file", "blob", match[2]!], cwd)), executable: match[1] === "100755" };
}

/** Attribute final changes to the finite approved transformations, not just
 * to names within their scope. An in-scope edit from an unrelated actor is
 * no more eligible for this commit than an out-of-scope edit. */
function expectedOrganizerChanges(host: BuilderPhaseCommitHost, binding: BuilderPhaseCommitBinding): Map<string, PlannedEntry> | null {
  if (!binding.organizerTrace) return null;
  const plan = host.organizerPlan?.();
  if (!plan || plan.integrationId !== binding.organizerTrace.integrationId) return fail("organizer-commit-plan");
  const original = new Map(binding.paths.map(path => [path, committedEntry(binding.worktreeRoot, binding.startSha, path)]));
  const expected = new Map(original);
  const move = (source: string, destination: string) => {
    const entry = expected.get(source);
    if (!entry || !expected.has(destination)) return fail("organizer-commit-plan-move");
    expected.set(source, null); expected.set(destination, entry);
  };
  for (const { scope, effect } of plan.phases) {
    if (effect.kind === "move-file/v1") move(`${scope}/${effect.source}`, `${scope}/${effect.destination}`);
    else {
      const output = `${scope}/index.ts`;
      if (!expected.has(output)) return fail("organizer-commit-plan-generator");
      expected.set(output, { sha256: workflowDigest([...effect.modules].sort().map(module => `export * from './${module}.js';\n`).join("")),
        executable: expected.get(output)?.executable ?? false });
    }
  }
  for (const entry of plan.moves) move(`${entry.sourceScope}/${entry.source}`, `${entry.destinationScope}/${entry.destination}`);
  return new Map([...expected].filter(([path, version]) => digest(version) !== digest(original.get(path))));
}

/** Stage exact assigned changes and create a single local commit. The effect
 * barrier is durable before commit; unknown effects are never retried. This
 * requires the future worker's native source owner, not merely a dispatch slot. */
export function commitBuilderPhaseOnce(host: BuilderPhaseCommitHost) {
  return withPreparedWorkflowLocks(host.locks, scope => {
    const binding = bindingOf(host), id = recordId(binding), records = host.store.records();
    if (records.includes(`${id}.intent.json`) || records.includes(`${id}.1.json`)) return fail("phase-commit-original-attempt");
    const cwd = binding.worktreeRoot, before = snapshot(binding);
    const nativeBefore = captureNativeScope(cwd);
    if (digest(nativeBefore.git) !== digest(before)) return fail("phase-commit-checkout");
    if (binding.organizerTrace && git(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--"], cwd).length) return fail("organizer-commit-index-occupied");
    if (before.head !== binding.startSha || !before.statusEntries?.length || before.statusEntries.some(entry => entry.kind === "unmerged"
      || entry.sourcePath !== undefined || !binding.paths.includes(entry.path))) return fail("phase-commit-outside-scope");
    const paths = [...new Set(before.statusEntries.map(entry => entry.path))].sort();
    const expected = expectedOrganizerChanges(host, binding);
    if (expected && (digest(paths) !== digest([...expected.keys()].sort()) || nativeBefore.files.some(file => {
      const actual = file.kind === "missing" ? null : { sha256: file.sha256, executable: Boolean(file.mode & 0o111) };
      return !expected.has(file.path) || digest(actual) !== digest(expected.get(file.path));
    }))) return fail("organizer-commit-unattributed-change");
    assertSupportedLocalGitEffects(cwd, git, { action: "stage", paths });
    assertSupportedLocalGitEffects(cwd, git, { action: "commit", paths });
    // The original attempt owns even partial staging. Stage only the observed
    // literal scope; the index is verified against working bytes and the diff.
    const beforeIntent = { schemaVersion: "foreground-builder-stage-intent/v1", bindingSha256: digest(binding), snapshotSha256: digest(before), paths };
    if (host.store.publish(scope, `${id}.intent.json`, beforeIntent) !== "published") return fail("phase-commit-original-attempt");
    if (digest(bindingOf(host)) !== digest(binding) || digest(captureNativeScope(cwd)) !== digest(nativeBefore)) return fail("phase-commit-before-stage-drift");
    try { git(["add", "-A", "--", ...paths], cwd); } catch { return fail("phase-commit-stage-unconfirmed"); }
    const staged = snapshot(binding);
    if (staged.head !== binding.startSha || staged.statusEntries?.some(entry => entry.kind !== "ordinary" || entry.sourcePath !== undefined || !paths.includes(entry.path))) return fail("phase-commit-index-scope");
    const changed = changedPaths(git(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", binding.startSha, "--"], cwd));
    if (digest(paths) !== digest(changed)) return fail("phase-commit-index-scope");
    assertLocalGitIndexMatchesWorking(cwd, git, paths);
    const intent: CommitIntent = { schemaVersion: "foreground-builder-commit-intent/v1", bindingSha256: digest(binding), indexSha256: localGitIndexFingerprint(cwd, git), paths };
    if (host.store.publish(scope, `${id}.1.json`, intent) !== "published") return fail("phase-commit-original-attempt");
    if (digest(bindingOf(host)) !== intent.bindingSha256 || digest(snapshot(binding)) !== digest(staged)
      || localGitIndexFingerprint(cwd, git) !== intent.indexSha256) return fail("phase-commit-before-effect-drift");
    assertLocalGitIndexMatchesWorking(cwd, git, paths);
    assertSupportedLocalGitEffects(cwd, git, { action: "commit", paths });
    try { git(["commit", "-m", commitSubject(binding)], cwd); }
    catch { return fail("phase-commit-effect-unconfirmed"); }
    const result = exactCandidate(binding, intent);
    if (host.store.publish(scope, `${id}.2.json`, { schemaVersion: "foreground-builder-commit-result/v1", intentSha256: digest(intent), ...result }) !== "published") return fail("phase-commit-original-attempt");
    return result;
  });
}

type ObservedCommit = ReturnType<typeof exactCandidate> & { phaseAccepted: false; custodyReleased: false };

/** Original bytes only, under the caller's independent read authentication.
 * The native check owner can bind a receipt while the same locks are held. */
export function withOriginalBuilderPhaseCommit<T>(host: BuilderPhaseCommitHost, loadedPaths: readonly string[],
  use: (commit: ObservedCommit, scope: PreparedLockScope) => T): T {
  return withPreparedWorkflowLocks(host.locks, scope => {
    const binding = bindingOf(host), id = recordId(binding);
    const stage = host.store.read(`${id}.intent.json`) as { schemaVersion?: string; bindingSha256?: string; snapshotSha256?: string; paths?: string[] };
    const intent = host.store.read(`${id}.1.json`) as CommitIntent;
    if (stage?.schemaVersion !== "foreground-builder-stage-intent/v1" || !sha256.test(stage.snapshotSha256 ?? "") || stage.bindingSha256 !== digest(binding)
      || intent?.schemaVersion !== "foreground-builder-commit-intent/v1" || intent.bindingSha256 !== stage.bindingSha256
      || !sha256.test(intent.indexSha256) || !Array.isArray(intent.paths) || !intent.paths.length || intent.paths.some(path => !binding.paths.includes(path))
      || digest(stage.paths) !== digest(intent.paths)) return fail("phase-commit-original-attempt");
    const result = exactCandidate(binding, intent);
    const expected = expectedOrganizerChanges(host, binding);
    if (expected && (digest(result.paths) !== digest([...expected.keys()].sort()) || [...expected].some(([path, version]) =>
      digest(committedEntry(binding.worktreeRoot, result.endSha, path)) !== digest(version)))) return fail("organizer-commit-unattributed-change");
    // Explicit check inputs (not merely files that changed) must exist in the
    // index and match the committed bytes and mode. No ignored/untracked input.
    for (const path of new Set(loadedPaths)) {
      if (typeof path !== "string" || !path || path.startsWith("/") || path.split("/").some(part => !part || part === "." || part === "..")) return fail("phase-commit-check-input");
      const indexed = git(["ls-files", "--error-unmatch", "--", path], binding.worktreeRoot);
      if (indexed.toString("utf8").trim() !== path) return fail("phase-commit-check-input");
    }
    assertLocalGitIndexMatchesWorking(binding.worktreeRoot, git, loadedPaths);
    if (digest(exactCandidate(binding, intent)) !== digest(result)) return fail("phase-commit-candidate-drift");
    const observed = host.store.read(`${id}.2.json`);
    if (digest(observed) !== digest({ schemaVersion: "foreground-builder-commit-result/v1", intentSha256: digest(intent), ...result })) return fail("phase-commit-original-attempt");
    return use({ ...result, phaseAccepted: false, custodyReleased: false }, scope);
  });
}

export function readOriginalBuilderPhaseCommit(host: BuilderPhaseCommitHost, loadedPaths: readonly string[] = []) {
  return withOriginalBuilderPhaseCommit(host, loadedPaths, commit => commit);
}
