import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NativeExecutionEvidence, ProtectedWorkflowStore, withExecutionWorktreeAdmission, withPreparedTicketCapacity, type PreparedTicketCapacityTransaction } from "@pa-platform/pa-core";
import { commitBuilderPhaseOnce, readOriginalBuilderPhaseCommit, type BuilderPhaseCommitBinding } from "../builder-phase-commit.js";
import { registerBuilderPhaseWorker } from "../pi-extension/builder-phase-worker.js";
import type { PiRuntime, PiToolDefinition } from "../pi-extension/index.js";

async function fixture(run: (f: ReturnType<typeof prepare>) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "pa-builder-phase-commit-"));
  const env = process.env;
  try {
    process.env = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    await run(prepare(root));
  } finally { process.env = env; rmSync(root, { recursive: true, force: true }); }
}
function prepare(root: string) {
  const canonical = join(root, "repo"), worktreeRoot = join(root, "lease"), evidence = join(root, "evidence");
  mkdirSync(canonical); mkdirSync(evidence, { mode: 0o700 });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args], { cwd,
    env: process.env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
  git(canonical, "init", "-b", "develop");
  git(canonical, "config", "user.name", "Phase Fixture");
  git(canonical, "config", "user.email", "fixture@example.invalid");
  for (const name of ["phase.txt", "outside.txt"]) writeFileSync(join(canonical, name), "before\n");
  git(canonical, "add", "--", "phase.txt", "outside.txt"); git(canonical, "commit", "-m", "base");
  const branch = "feature/EX-1-phase", startSha = git(canonical, "rev-parse", "HEAD");
  git(canonical, "worktree", "add", "-b", branch, worktreeRoot, startSha);
  const [gitDir, gitCommonDir] = git(worktreeRoot, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").split("\n") as [string, string];
  const binding: BuilderPhaseCommitBinding = { deploymentId: "d-000001", attemptSha256: "a".repeat(64), worktreeRoot, gitDir, gitCommonDir, branch, startSha, paths: ["phase.txt"] };
  const store = new ProtectedWorkflowStore(evidence);
  let capacity: PreparedTicketCapacityTransaction | undefined;
  const locks = { repository: <T>(fn: () => T) => withPreparedTicketCapacity({ canonicalRepoKey: "example", canonicalRepoRoot: canonical }, tx => {
    capacity = tx; try { return fn(); } finally { capacity = undefined; }
  }), worktree: <T>(fn: () => T) => withExecutionWorktreeAdmission(canonical, worktreeRoot, capacity!, fn) };
  return { canonical, worktreeRoot, evidence, binding, store, git, host: { store, locks, authenticate: () => binding } };
}

test("explicit worker rejects all other tools and accepts only literal assigned, compare-and-swap text edits", () => fixture(async f => {
  const handlers = new Map<string, (...args: any[]) => any>();
  let tool: PiToolDefinition | undefined, active: string[] = [], valid = false;
  const runtime = { on(event: string, handler: (...args: any[]) => any) { handlers.set(event, handler); },
    setActiveTools(names: string[]) { active = names; }, registerTool(definition: PiToolDefinition) { tool = definition; } } as PiRuntime;
  const synthetic = { ...f.host, evidence: new NativeExecutionEvidence(f.store, f.evidence, f.host.locks),
    description: () => ({ phaseId: "fixture", paths: f.binding.paths, checks: ["fixture"] }),
    assignment: () => { throw new Error("no fixture check"); } };
  registerBuilderPhaseWorker(runtime, () => { if (!valid) throw new Error("not the authorized actor"); return synthetic; });
  const call = (args: Record<string, unknown>) => tool!.execute("fixture", args, undefined, undefined, {});
  handlers.get("session_start")!({}, {});
  assert.deepEqual(active, []);
  assert.equal((await call({ action: "read", path: "phase.txt" })).isError, true);
  valid = true;
  handlers.get("session_start")!({}, {});
  assert.deepEqual(active, ["pa_builder_phase"]);
  assert.equal(handlers.get("tool_call")!({ toolName: "bash", input: {} }).block, true);
  assert.equal((await call({ action: "read", path: "outside.txt" })).isError, true);
  assert.equal((await call({ action: "handback", candidateSha: f.binding.startSha })).isError, true);
  assert.equal((await call({ action: "handback" })).isError, true);
  assert.equal((await call({ action: "read-handback" })).isError, true);
  assert.deepEqual(f.store.records(), []);
  assert.equal((await call({ action: "write", path: "phase.txt", expectedSha256: null, content: "after\n" })).isError, true);
  const initial = JSON.parse((await call({ action: "read", path: "phase.txt" })).content[0]!.text);
  valid = false;
  assert.equal((await call({ action: "write", path: "phase.txt", expectedSha256: initial.sha256, content: "after\n" })).isError, true);
  valid = true;
  const ok = await call({ action: "write", path: "phase.txt", expectedSha256: initial.sha256, content: "after\n" });
  assert.equal(ok.isError, undefined);
  assert.equal(readFileSync(join(f.worktreeRoot, "phase.txt"), "utf8"), "after\n");
  assert.equal((await call({ action: "write", path: "phase.txt", expectedSha256: initial.sha256, content: "stale\n" })).isError, true);
  assert.equal((await call({ action: "commit" })).isError, undefined);
  assert.equal((await call({ action: "write", path: "phase.txt", expectedSha256: JSON.parse(ok.content[0]!.text).sha256, content: "too late\n" })).isError, true);
  assert.equal(readFileSync(join(f.canonical, "outside.txt"), "utf8"), "before\n");
  handlers.get("session_shutdown")!();
  assert.equal((await call({ action: "assignment" })).isError, true);
}));

test("an assigned path may not target a symlink, or create a file outside admitted scope", () => fixture(async f => {
  const file = join(f.worktreeRoot, "phase.txt");
  rmSync(file);
  symlinkSync(join(f.canonical, "outside.txt"), file);
  const { accessBuilderPhaseFile } = await import("../builder-phase-worker.js");
  const host = { ...f.host, evidence: new NativeExecutionEvidence(f.store, f.evidence, f.host.locks), description: () => ({ phaseId: "fixture", paths: f.binding.paths, checks: [] }), assignment: () => { throw new Error("no fixture check"); } };
  assert.throws(() => accessBuilderPhaseFile(host, "phase.txt", { expectedSha256: null, content: "deny\n" }), /phase-worker-file/);
  assert.throws(() => accessBuilderPhaseFile(host, "../outside.txt", { expectedSha256: null, content: "deny\n" }), /phase-worker-path/);
  assert.equal(readFileSync(join(f.canonical, "outside.txt"), "utf8"), "before\n");
}));

test("one commit writes only assigned paths; lost reply reads original candidate but grants no release", () => fixture(f => {
  const beforeIndex = readFileSync(join(f.canonical, ".git", "index"));
  writeFileSync(join(f.worktreeRoot, "phase.txt"), "after\n");
  // The caller drops the successful result, then reads from the same owner.
  commitBuilderPhaseOnce(f.host);
  const original = readOriginalBuilderPhaseCommit(f.host);
  assert.deepEqual(original.paths, ["phase.txt"]);
  assert.equal(original.endSha, f.git(f.worktreeRoot, "rev-parse", "HEAD"));
  assert.equal(f.git(f.worktreeRoot, "show", "HEAD:phase.txt"), "after");
  assert.equal(f.git(f.worktreeRoot, "rev-parse", "HEAD^"), f.binding.startSha);
  assert.equal(original.phaseAccepted, false);
  assert.equal(original.custodyReleased, false);
  assert.deepEqual(readOriginalBuilderPhaseCommit(f.host, ["outside.txt"]), original);
  f.git(f.worktreeRoot, "update-index", "--assume-unchanged", "outside.txt");
  writeFileSync(join(f.worktreeRoot, "outside.txt"), "hidden drift\n");
  assert.throws(() => readOriginalBuilderPhaseCommit(f.host, ["outside.txt"]), /EXECUTION_CHECKED_CONTENT_UNPROVEN/);
  writeFileSync(join(f.worktreeRoot, "outside.txt"), "before\n");
  f.git(f.worktreeRoot, "update-index", "--no-assume-unchanged", "outside.txt");
  assert.throws(() => commitBuilderPhaseOnce(f.host), /phase-commit-original-attempt/);
  assert.deepEqual(readOriginalBuilderPhaseCommit(f.host), original);
  assert.deepEqual(readFileSync(join(f.canonical, ".git", "index")), beforeIndex);
  assert.equal(f.git(f.canonical, "rev-parse", "HEAD"), f.binding.startSha);
  assert.equal(f.git(f.canonical, "status", "--porcelain"), "");
  rmSync(join(f.evidence, f.store.records().find(name => name.endsWith(".2.json"))!));
  assert.throws(() => readOriginalBuilderPhaseCommit(f.host));
  assert.throws(() => commitBuilderPhaseOnce(f.host), /phase-commit-original-attempt/);
  assert.equal(f.git(f.worktreeRoot, "rev-parse", "HEAD"), original.endSha);
}));

test("out-of-scope changes or unavailable native actor reject before staging or committing", () => fixture(f => {
  writeFileSync(join(f.worktreeRoot, "phase.txt"), "after\n");
  writeFileSync(join(f.worktreeRoot, "outside.txt"), "outside\n");
  assert.throws(() => commitBuilderPhaseOnce({ ...f.host, authenticate() { throw Error("not the native worker"); } }), /not the native worker/);
  assert.throws(() => commitBuilderPhaseOnce(f.host), /phase-commit-outside-scope/);
  assert.equal(f.git(f.worktreeRoot, "diff", "--cached", "--name-only"), "");
  assert.equal(f.git(f.worktreeRoot, "rev-parse", "HEAD"), f.binding.startSha);
  assert.deepEqual(f.store.records(), []);
}));

test("a failed commit keeps the original intent and staged candidate without blind retry", () => fixture(f => {
  f.git(f.canonical, "config", "--unset", "user.email");
  f.git(f.canonical, "config", "user.useConfigOnly", "true");
  writeFileSync(join(f.worktreeRoot, "phase.txt"), "after\n");
  assert.throws(() => commitBuilderPhaseOnce(f.host), /phase-commit-effect-unconfirmed/);
  const retained = f.store.records();
  assert.equal(retained.length, 2);
  assert.equal(f.git(f.worktreeRoot, "diff", "--cached", "--name-only"), "phase.txt");
  assert.equal(f.git(f.worktreeRoot, "rev-parse", "HEAD"), f.binding.startSha);
  f.git(f.canonical, "config", "user.email", "fixture@example.invalid");
  assert.throws(() => commitBuilderPhaseOnce(f.host), /phase-commit-original-attempt/);
  assert.deepEqual(f.store.records(), retained);
}));

test("changed checkout invalidates a delayed original result without changing history", () => fixture(f => {
  writeFileSync(join(f.worktreeRoot, "phase.txt"), "after\n");
  const commit = commitBuilderPhaseOnce(f.host);
  writeFileSync(join(f.worktreeRoot, "outside.txt"), "later drift\n");
  assert.throws(() => readOriginalBuilderPhaseCommit(f.host), /phase-commit-candidate/);
  assert.equal(f.git(f.worktreeRoot, "rev-parse", "HEAD"), commit.endSha);
  assert.equal(readFileSync(join(f.worktreeRoot, "outside.txt"), "utf8"), "later drift\n");
}));
