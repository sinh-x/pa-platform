import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseTrackedRunArgs, runTrackedSession, type TrackedLaunch, type TrackedRuntime } from "../deploy/tracked-run.js";
import { resolveTrackedWorktree, trackedWorktreeNotStarted } from "../deploy/tracked-worktree.js";
import { TreehouseClient } from "../deploy/treehouse.js";
import { closeDb, getDeploymentEvents } from "../registry/index.js";
import type { Ticket } from "../tickets/types.js";

const ticket = "TST-42", branch = "feature/TST-42-smoke", holder = "pa:registered:TST-42";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pa-tracked-worktree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), worktree = join(root, "slot"), other = join(root, "other");
  mkdirSync(repo);
  git(repo, "init", "-b", "develop");
  git(repo, "commit", "--allow-empty", "-m", "Fixture");
  git(repo, "branch", branch);
  git(repo, "worktree", "add", "--detach", worktree);
  git(repo, "worktree", "add", "--detach", other);
  const state = { entries: [{ path: worktree, status: "available" } as object], fail: "", wrongAfterGet: false };
  const calls: string[][] = [];
  const allocation = { path: worktree, lease_id: "lease-1", lease_holder: holder };
  const treehouse = new TreehouseClient({ protocol: "validated-json", run: (args, cwd) => {
    assert.equal(cwd, repo);
    calls.push([...args]);
    assert.notEqual(args[0], "--version", "only the managed client pins a binary version");
    if (state.fail === args[0]) throw new Error("PRIVATE raw subprocess error");
    if (args[0] === "status") return { status: 0, stdout: Buffer.from(JSON.stringify(state.entries)), stderr: Buffer.alloc(0) };
    assert.deepEqual(args, ["get", "--lease", "--lease-holder", holder, "--json", "--no-fetch"]);
    state.entries = [{ ...allocation, status: "leased", ...(state.wrongAfterGet ? { lease_id: "other-lease" } : {}) }];
    return { status: 0, stdout: Buffer.from(JSON.stringify(allocation)), stderr: Buffer.alloc(0) };
  } });
  const deps = { treehouse, loadRepos: () => ({ registered: { path: repo } }), ticket: () => ({ id: ticket, linkedBranches: [{ repo: "registered", branch }] } as Ticket) };
  return { root, repo, worktree, other, deps, state, calls, allocation, resolve: (dryRun: boolean, cwd = other) => resolveTrackedWorktree({ cwd, ticket, dryRun, env }, deps) };
}

test("worktree selection requires an explicit ticket ID and preserves runtime passthrough", () => {
  const runtime = { cli: "ppa" };
  for (const argv of [["--ticket-worktree"], ["--ticket-worktree", "--ticket", "invalid"]]) {
    assert.match((parseTrackedRunArgs(argv, runtime) as { error: string }).error, /explicit ticket ID/);
  }
  assert.deepEqual(parseTrackedRunArgs(["--ticket-worktree", "--ticket", ticket], runtime), { dryRun: false, passthrough: [], ticketWorktree: true, ticket });
  assert.deepEqual(parseTrackedRunArgs(["--", "--ticket-worktree"], runtime), { dryRun: false, passthrough: ["--ticket-worktree"] });
});

test("from another checkout, preview predicts allocation without acquiring or switching, then live allocates and switches", t => {
  const f = fixture(t);
  assert.deepEqual(f.resolve(true), { kind: "would-acquire", repoRoot: f.repo });
  assert.deepEqual(f.calls.map(args => args[0]), ["status"]);
  assert.equal(git(f.worktree, "rev-parse", "--abbrev-ref", "HEAD").trim(), "HEAD");
  assert.deepEqual(f.resolve(false), { kind: "acquired", repoRoot: f.repo, cwd: f.worktree, branch });
  assert.deepEqual(f.calls.map(args => args[0]), ["status", "status", "get", "status"]);
  assert.equal(git(f.worktree, "branch", "--show-current").trim(), branch);
});

test("reuses the existing lease, never switches on preview, and does not force a dirty or occupied branch", t => {
  const f = fixture(t);
  f.state.entries = [{ ...f.allocation, status: "leased" }];
  assert.deepEqual(f.resolve(true), { kind: "reused", repoRoot: f.repo, cwd: f.worktree, branch: "detached HEAD" });
  const dirty = join(f.worktree, "keep.txt");
  writeFileSync(dirty, "keep me");
  assert.match((f.resolve(false) as { warning: string }).warning, /local changes/);
  assert.equal(readFileSync(dirty, "utf8"), "keep me");
  rmSync(dirty);
  git(f.other, "switch", branch);
  const occupied = f.resolve(false);
  assert.ok(occupied.kind === "reused");
  assert.equal(occupied.branch, "detached HEAD");
  assert.match(occupied.warning!, /did not force a switch/);
  assert.ok(f.calls.every(args => args[0] === "status"));
});

test("refusing a switch preserves ignored files that the linked branch would overwrite", t => {
  const f = fixture(t);
  f.state.entries = [{ ...f.allocation, status: "leased" }];
  writeFileSync(join(f.repo, ".git", "info", "exclude"), "keep.txt\n");
  git(f.repo, "switch", branch);
  writeFileSync(join(f.repo, "keep.txt"), "tracked on linked branch");
  git(f.repo, "add", "-f", "keep.txt");
  git(f.repo, "commit", "-m", "Track a formerly ignored file");
  git(f.repo, "switch", "develop");
  const keep = join(f.worktree, "keep.txt");
  writeFileSync(keep, "ignored local data");
  assert.equal(git(f.worktree, "status", "--porcelain"), "");
  const result = f.resolve(false);
  assert.ok(result.kind === "reused");
  assert.equal(result.branch, "detached HEAD");
  assert.match(result.warning!, /did not force a switch/);
  assert.equal(readFileSync(keep, "utf8"), "ignored local data");
});

test("an unregistered repository falls back to its primary directory name and leaves an unlinked checkout alone", t => {
  const f = fixture(t);
  const treehouse = { inspectAvailability: () => ({ entries: [{ path: f.worktree, leased: true, leaseHolder: "pa:repo:TST-42" }], hasAvailable: false }),
    getLease: () => assert.fail("must reuse") };
  assert.deepEqual(resolveTrackedWorktree({ cwd: f.other, ticket, dryRun: false, env }, { treehouse, loadRepos: () => ({}), ticket: () => undefined }),
    { kind: "reused", repoRoot: f.repo, cwd: f.worktree, branch: "detached HEAD" });
});

for (const failure of ["pool full", "duplicate leases", "Treehouse missing", "non Git", "wrong checkout", "unconfirmed allocation"] as const) {
  test(`tracked worktree diagnostics: ${failure}`, t => {
    const f = fixture(t);
    let cwd = f.repo;
    if (failure === "pool full") f.state.entries = [{ path: f.worktree, status: "busy" }];
    if (failure === "duplicate leases") f.state.entries = [{ ...f.allocation, status: "leased" }, { ...f.allocation, path: f.other, lease_id: "lease-2", status: "leased" }];
    if (failure === "Treehouse missing") f.state.fail = "status";
    if (failure === "non Git") cwd = f.root;
    if (failure === "wrong checkout") f.state.entries = [{ ...f.allocation, path: f.repo, status: "leased" }];
    if (failure === "unconfirmed allocation") f.state.wrongAfterGet = true;
    assert.throws(() => f.resolve(false, cwd), error => {
      const message = trackedWorktreeNotStarted(error);
      assert.match(message, /^Session not started: no runtime process or deployment record/);
      for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(`${label}:`).length, 2);
      assert.ok(message.length <= 2000);
      assert.doesNotMatch(message, /PRIVATE/);
      if (failure === "unconfirmed allocation") assert.match(message, /a lease may remain/);
      else assert.ok(!f.calls.some(args => args[0] === "get"));
      return true;
    });
  });
}

test("both runtime launches use the selected checkout and record canonical and execution roots separately", async t => {
  const f = fixture(t);
  f.state.entries = [{ ...f.allocation, status: "leased" }];
  const saved = process.env;
  process.env = { ...env, PA_AI_USAGE_HOME: join(f.root, "usage"), PA_REGISTRY_DB: join(f.root, "registry.db"), PA_TICKET_ID: ticket };
  t.after(() => { closeDb(); process.env = saved; });
  const deployments = join(process.env.PA_AI_USAGE_HOME!, "deployments");
  for (const [runtime, cli] of [["pi", "ppa"], ["claudecode", "cpa"]] as const) {
    let launch: TrackedLaunch | undefined;
    const adapter: TrackedRuntime = { runtime, cli, label: cli, defaultModel: "fixture", sessionFileName: `session-${runtime}.txt`, command(input) {
      launch = input;
      return { binary: cli, args: [] };
    } };
    let invoked = false;
    const stdout: string[] = [], stderr: string[] = [];
    const deps = { cwd: f.other, worktree: f.deps, io: {stdout: (s: string) => stdout.push(s), stderr: (s: string) => stderr.push(s)},
      run: async (_binary: string, _args: readonly string[], opts: { cwd: string }) => {
        invoked = true;
        assert.equal(opts.cwd, f.worktree);
        return { exitCode: 0 };
      } };
    const before = existsSync(deployments) ? readdirSync(deployments) : [];
    assert.equal(await runTrackedSession(["--ticket-worktree"], adapter, deps), 1);
    assert.match(stderr[0]!, /Add --ticket/);
    assert.equal(invoked, false);
    assert.deepEqual(existsSync(deployments) ? readdirSync(deployments) : [], before);
    f.state.entries = [{ path: f.worktree, status: "busy" }];
    assert.equal(await runTrackedSession(["--ticket", ticket, "--ticket-worktree"], adapter, deps), 1);
    assert.match(stderr[1]!, /no available worktree/);
    assert.equal(invoked, false);
    assert.deepEqual(existsSync(deployments) ? readdirSync(deployments) : [], before);
    f.state.entries = [{ ...f.allocation, status: "leased" }];
    assert.equal(await runTrackedSession(["--ticket", ticket, "--ticket-worktree"], adapter, deps), 0);
    assert.equal(invoked, true);
    const [start] = getDeploymentEvents(launch!.deploymentId);
    assert.deepEqual([start?.repo, start?.repo_root, start?.worktree_root], [f.worktree, f.repo, f.worktree]);
    const primer = readFileSync(launch!.primerPath, "utf8");
    const facts = primer.split("## Launch facts")[1]!;
    assert.match(facts, /No managed admission, writer lease, custody or isolation/);
    assert.match(facts, /PA tool protection is unavailable. Runtime permissions still apply/);
    assert.doesNotMatch(facts, /PA checks tool commands/);
    assert.equal(stderr.filter(line => line.includes("PA tool protection is unavailable")).length, 1);
    assert.match(primer, /Checkout kind: linked worktree/);
    assert.ok(primer.includes(`Primary repository root: ${f.repo}`));
    assert.ok(primer.includes(`Branch: ${branch}`));
    assert.match(primer, /Ticket worktree: reused/);
    assert.ok(primer.includes(`cwd: ${f.worktree}\nrepo: ${f.worktree}`));
    assert.ok(stdout[0]?.startsWith(`Worktree: ${f.worktree}`));
  }
});

test("a busy retained checkout is checked before switching the ticket branch across runtimes", async t => {
  const f = fixture(t);
  f.state.entries = [{ ...f.allocation, status: "leased" }];
  const saved = process.env;
  process.env = { ...env, PA_AI_USAGE_HOME: join(f.root, "usage"), PA_REGISTRY_DB: join(f.root, "registry.db") };
  t.after(() => { closeDb(); process.env = saved; });
  const before = git(f.worktree, "rev-parse", "HEAD");
  for (const runtime of ["pi", "claudecode", "codex"] as const) {
    const adapter: TrackedRuntime = { runtime, cli: "fixture", label: runtime, defaultModel: "fixture",
      sessionFileName: "fixture", command: assert.fail };
    const output: string[] = [];
    const code = await runTrackedSession(["--headless", "--objective", "work", "--ticket", ticket, "--ticket-worktree"], adapter,
      { cwd: f.other, worktree: f.deps, io: { stdout: assert.fail, stderr: line => output.push(line) }, detach: assert.fail,
        runningSessions: () => [{ deploy_id: "d-aaaaaa", status: "running", team: "general", repo: f.worktree,
          runtime: runtime === "codex" ? "pi" : "codex", pid: 99999999, started_at: new Date().toISOString() }] });
    assert.equal(code, 1);
    assert.match(output.join(" "), /d-aaaaaa/);
    assert.equal(git(f.worktree, "rev-parse", "HEAD"), before);
    assert.equal(git(f.worktree, "branch", "--show-current"), "");
    assert.equal(git(f.worktree, "status", "--porcelain"), "");
    assert.deepEqual(f.state.entries, [{ ...f.allocation, status: "leased" }]);
  }
});
