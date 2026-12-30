import { writeRogueOne } from "./tracked-launch-fixture.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseTrackedRunArgs, runTrackedSession, type TrackedLaunch, type TrackedRuntime } from "../deploy/tracked-run.js";
import { resolveTrackedWorktree, trackedWorktreeNotStarted } from "../deploy/tracked-worktree.js";
import { MAX_TREEHOUSE_JSON_BYTES, TreehouseClient, type TreehouseCommandResult } from "../deploy/treehouse.js";
import { closeDb, getDb, getDeploymentEvents } from "../registry/index.js";
import type { Ticket } from "../tickets/types.js";
import { TicketStore } from "../tickets/store.js";
import { parseWorktreeBindings, worktreeReturnStateDir } from "../worktree-return/state.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";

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
  const state = { entries: [{ path: worktree, status: "available" } as object], fail: "", wrongAfterGet: false, holder, get: undefined as (() => TreehouseCommandResult) | undefined, verificationFails: false };
  const calls: string[][] = [];
  const allocation = { path: worktree, lease_id: "lease-1", lease_holder: holder };
  const treehouse = new TreehouseClient({ protocol: "validated-json", run: (args, cwd) => {
    assert.equal(cwd, repo);
    calls.push([...args]);
    assert.notEqual(args[0], "--version", "only the managed client pins a binary version");
    if (state.fail === args[0]) throw new Error("PRIVATE raw subprocess error");
    if (args[0] === "status" && state.verificationFails) return refused();
    if (args[0] === "status") return { status: 0, stdout: Buffer.from(JSON.stringify(state.entries)), stderr: Buffer.alloc(0) };
    assert.deepEqual(args, ["get", "--lease", "--lease-holder", state.holder, "--json", "--no-fetch"]);
    if (state.get) return state.get();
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

for (const failure of ["duplicate leases", "Treehouse missing", "non Git", "wrong checkout", "unconfirmed allocation"] as const) {
  test(`tracked worktree diagnostics: ${failure}`, t => {
    const f = fixture(t);
    let cwd = f.repo;
    const duplicates = failure === "duplicate leases" ? [f.worktree, f.other] : [];
    const heads = duplicates.map(path => git(path, "rev-parse", "HEAD"));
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
      if (failure === "duplicate leases") {
        assert.match(message, /More than one worktree/);
        assert.deepEqual(f.calls, [statusCall]);
        assert.deepEqual(duplicates.map(path => git(path, "rev-parse", "HEAD")), heads);
        for (const path of duplicates) assert.equal(git(path, "branch", "--show-current"), "");
      }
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
  process.env = { ...env, PA_PLATFORM_TEAMS: writeRogueOne(f.root), PA_AI_USAGE_HOME: join(f.root, "usage"), PA_REGISTRY_DB: join(f.root, "registry.db"), PA_TICKET_ID: ticket };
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
    f.state.entries = [{ path: f.other, status: "busy" }];
    f.state.get = refused;
    assert.equal(await runTrackedSession(["--ticket", ticket, "--ticket-worktree"], adapter, deps), 1);
    assert.match(stderr[1]!, /Treehouse refused/);
    assert.equal(invoked, false);
    assert.deepEqual(existsSync(deployments) ? readdirSync(deployments) : [], before);
    f.state.get = undefined;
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
  process.env = { ...env, PA_PLATFORM_TEAMS: writeRogueOne(f.root), PA_AI_USAGE_HOME: join(f.root, "usage"), PA_REGISTRY_DB: join(f.root, "registry.db") };
  t.after(() => { closeDb(); process.env = saved; });
  const before = git(f.worktree, "rev-parse", "HEAD");
  for (const runtime of ["pi", "claudecode", "codex"] as const) {
    const adapter: TrackedRuntime = { runtime, cli: "fixture", label: runtime, defaultModel: "fixture",
      sessionFileName: "fixture", command: assert.fail };
    const output: string[] = [];
    const code = await runTrackedSession(["--headless", "--objective", "work", "--ticket", ticket, "--ticket-worktree"], adapter,
      { cwd: f.other, worktree: f.deps, io: { stdout: assert.fail, stderr: line => output.push(line) }, detach: assert.fail,
        runningSessions: () => [{ deploy_id: "d-aaaaaa", status: "running", team: "rogue-one", mode: "rogue-one", repo: f.worktree,
          runtime: runtime === "codex" ? "pi" : "codex", pid: 99999999, started_at: new Date().toISOString() }] });
    assert.equal(code, 1);
    assert.match(output.join(" "), /d-aaaaaa/);
    assert.doesNotMatch(output.join(" "), /granted a new/);
    assert.equal(git(f.worktree, "rev-parse", "HEAD"), before);
    assert.equal(git(f.worktree, "branch", "--show-current"), "");
    assert.equal(git(f.worktree, "status", "--porcelain"), "");
    assert.deepEqual(f.state.entries, [{ ...f.allocation, status: "leased" }]);
  }
});

const refused = (): TreehouseCommandResult => ({
  status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("PRIVATE in use or dirty max_trees treehouse.toml\nReason: \x1b[31m"),
});
const statusCall = ["status", "--json"];
const request = (who: string) => [statusCall, ["get", "--lease", "--lease-holder", who, "--json", "--no-fetch"]];
function busy(t: TestContext, mode = "leased") {
  const f = fixture(t);
  const foreign = { path: f.other, status: "leased", lease_id: "other-id", lease_holder: "pa:registered:TST-99" };
  f.state.entries = mode === "in-use" ? [{ path: f.other, status: mode }] : [foreign];
  if (mode === "dirty") f.state.entries.push({ path: f.worktree, status: mode });
  const paths = mode === "dirty" ? [f.other, f.worktree] : [f.other];
  for (const path of paths) writeFileSync(join(path, "keep"), path);
  const snapshot = () => paths.map(path => [git(path, "rev-parse", "HEAD"), git(path, "rev-parse", "--abbrev-ref", "HEAD"), readFileSync(join(path, "keep"), "utf8")]);
  const before = snapshot(), rows = structuredClone(f.state.entries);
  const preservedWork = () => assert.deepEqual(snapshot(), before);
  const preserved = () => {
    preservedWork();
    for (const row of rows) assert.ok(f.state.entries.some(entry => JSON.stringify(entry) === JSON.stringify(row)));
  };
  const append = (name = "new") => {
    const path = join(f.root, name);
    git(f.repo, "worktree", "add", "--detach", path);
    const grant = { path, lease_id: name, lease_holder: f.state.holder };
    f.state.entries.push({ ...grant, status: "leased" });
    return { status: 0, stdout: Buffer.from(JSON.stringify(grant)), stderr: Buffer.alloc(0) };
  };
  f.state.get = () => append();
  return { ...f, foreign, append, preserved, preservedWork };
}

for (const mode of ["leased", "in-use", "dirty"]) test(`AC1 append with existing ${mode} slot`, t => {
  const f = busy(t, mode);
  assert.deepEqual(f.resolve(false), { kind: "acquired", repoRoot: f.repo, cwd: join(f.root, "new"), branch });
  assert.deepEqual(f.calls, [...request(holder), statusCall]);
  f.preserved();
});

function diagnostic(message: string) {
  assert.ok(message.startsWith("Session not started: no runtime process or deployment record was created.\n"));
  assert.ok(message.length <= 2000);
  for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(label + ":").length, 2);
  assert.doesNotMatch(message, /PRIVATE|in use or dirty|max_trees|treehouse\.toml|\x1b|\.\.\./);
}

function refusal(message: string) {
  diagnostic(message);
  assert.match(message, /Treehouse refused .*returned no lease.*same slots and leases and no lease for this ticket.*cause is unknown/);
  assert.match(message, /Impact: none.*Actor: operator.*Approval: none to ask.*Prerequisite:.*Retry only after.*admission/);
  assert.doesNotMatch(message, /may remain|requested no|unchanged/);
}

test("AC3 and AC5 preview and reuse around a foreign lease", t => {
  const f = busy(t);
  assert.deepEqual(f.resolve(true), { kind: "would-acquire", repoRoot: f.repo });
  f.state.entries.push({ ...f.allocation, status: "leased" });
  assert.deepEqual(f.resolve(true), { kind: "reused", repoRoot: f.repo, cwd: f.worktree, branch: "detached HEAD" });
  assert.equal(git(f.worktree, "branch", "--show-current"), "");
  assert.deepEqual(f.resolve(false), { kind: "reused", repoRoot: f.repo, cwd: f.worktree, branch });
  assert.deepEqual(f.calls, [statusCall, statusCall, statusCall]);
  f.preserved();
});

for (const reorder of [false, true]) test(`AC6 explicit refusal, reordered=${reorder}`, t => {
  const f = busy(t, reorder ? "dirty" : "leased");
  f.state.get = () => {
    if (reorder) f.state.entries.reverse();
    return refused();
  };
  assert.throws(() => f.resolve(false), error => {
    assert.equal((error as Error).message, "refused");
    const calls = structuredClone(f.calls);
    refusal(trackedWorktreeNotStarted(error));
    assert.deepEqual(f.calls, calls);
    return true;
  });
  assert.deepEqual(f.calls, [...request(holder), statusCall]);
  f.preserved();
});

test("AC12 hostile or missing context cannot supply formatter facts or trigger probes", () => {
  let probes = 0;
  const trap = () => { probes++; throw Error("PRIVATE"); };
  for (const error of [undefined, new Proxy({}, { get: trap, getPrototypeOf: trap }), Error("PRIVATE".padEnd(2000)), Error("PRIVATE".padEnd(2001))]) {
    const message = trackedWorktreeNotStarted(error);
    diagnostic(message);
    assert.match(message, /PA requested no new lease/);
  }
  assert.equal(probes, 0);
  const headline = "Session not started: no runtime process or deployment record was created.\n";
  for (const length of [2000, 2001]) {
    const value = "x".repeat(length);
    const output = headline + formatBoundedFiveFieldDiagnostic({
      condition: value, source: value, reason: value, correction: value, resumeAction: value,
    }, 2000 - headline.length);
    assert.equal(output.length, 2000);
  }
});

const first = "MVM-351", second = "MVM-352";
const identity = (id: string) => "pa:registered:" + id;
function launchFixture(t: TestContext, mode = "leased") {
  const f = busy(t, mode);
  const saved = process.env;
  closeDb();
  process.env = { ...env, PA_PLATFORM_TEAMS: writeRogueOne(f.root), NO_COLOR: "1", PA_PLATFORM_CONFIG: f.root, PA_AI_USAGE_HOME: f.root,
    PA_PLATFORM_DATA: join(f.root, "data"), PA_REGISTRY_DB: join(f.root, "registry.db") };
  t.after(() => { closeDb(); process.env = saved; });
  writeFileSync(join(f.root, "repos.yaml"), `repos:
  registered:
    path: ${f.repo}
    prefix: MVM
    develop_branch: develop
    feature_branch_pattern: "feature/<ticket>-<topic>"
`);
  const store = new TicketStore();
  writeFileSync(join(f.root, "tickets", "counter.json"), '{"MVM":350}');
  for (const id of [first, second]) {
    const subject = store.create({ project: "registered", title: "Fixture", summary: "Fixture", description: "",
      status: "implementing", priority: "high", type: "feature", assignee: "builder", estimate: "M",
      from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
    assert.equal(subject.id, id);
    assert.deepEqual(subject.linkedBranches, []);
  }
  const file = join(worktreeReturnStateDir(), "bindings.jsonl");
  const rows = () => existsSync(file) ? parseWorktreeBindings(readFileSync(file, "utf8")) : [];
  const deployments = join(f.root, "deployments");
  const evidence = () => [rows(), existsSync(deployments) ? readdirSync(deployments, { recursive: true }) : [],
    getDb().prepare("SELECT * FROM deployments").all(), getDb().prepare("SELECT * FROM registry_events").all()];
  const launch = async (id = first, runtime: "pi" | "claudecode" = "pi") => {
    f.calls.length = 0;
    f.state.holder = identity(id);
    const before = evidence();
    const starts: string[] = [], stdout: string[] = [], stderr: string[] = [];
    const commands: TrackedLaunch[] = [];
    const adapter: TrackedRuntime = { runtime, cli: runtime === "pi" ? "ppa" : "cpa", label: runtime, defaultModel: "fixture",
      sessionFileName: "session.txt", command(input) { commands.push(input); return { binary: "fixture", args: [] }; } };
    const code = await runTrackedSession(["--ticket", id, "--ticket-worktree"], adapter, {
      cwd: f.repo, worktree: { treehouse: f.deps.treehouse },
      io: { stdout: s => stdout.push(s), stderr: s => stderr.push(s) },
      run: async (_, _args, opts) => { starts.push(opts.cwd); return { exitCode: 0 }; },
    });
    const message = stderr.join("\n");
    if (code === 1) {
      assert.deepEqual(evidence(), before);
      assert.deepEqual([commands, starts, stdout], [[], [], []]);
      assert.equal(stderr.length, 1);
      diagnostic(message);
    }
    return { code, message, starts, commands, stdout: stdout.join("\n"), rows: rows(), calls: structuredClone(f.calls) };
  };
  return { ...f, launch };
}

type LaunchResult = Awaited<ReturnType<ReturnType<typeof launchFixture>["launch"]>>;
function checkLaunch(result: LaunchResult, repo: string,
  id: string, path: string, kind: "acquired" | "reused", bound = true) {
  assert.equal(result.code, 0, result.message);
  assert.deepEqual(result.starts, [path]);
  assert.equal(result.commands.length, 1);
  const launch = result.commands[0]!;
  const [start] = getDeploymentEvents(launch.deploymentId);
  assert.deepEqual([start?.repo, start?.repo_root, start?.worktree_root], [path, repo, path]);
  assert.ok(result.stdout.includes(`Worktree: ${path}`) && result.stdout.includes(kind));
  assert.ok(readFileSync(launch.primerPath, "utf8").includes("Ticket worktree: " + kind));
  if (bound) assert.doesNotMatch(result.message, /binding/);
  else assert.match(result.message, /could not verify the saved lease binding/);
  const prefix = kind === "acquired" ? [...request(identity(id)), statusCall] : [statusCall];
  assert.deepEqual(result.calls.slice(0, prefix.length), prefix);
  for (const call of result.calls.slice(prefix.length)) assert.deepEqual(call, statusCall);
  assert.deepEqual(result.rows, bound ? [{ repoKey: "registered", ticket: id, path, leaseId: "new", leaseHolder: identity(id) }] : []);
}

for (const runtime of ["pi", "claudecode"] as const) test(`AC2 AC7 ${runtime} refusal and independent grant`, async t => {
  const f = launchFixture(t);
  f.state.get = refused;
  const failed = await f.launch(first, runtime);
  assert.equal(failed.code, 1);
  refusal(failed.message);
  assert.deepEqual(failed.calls, [...request(identity(first)), statusCall]);
  f.preserved();
  f.state.get = () => f.append();
  checkLaunch(await f.launch(first, runtime), f.repo, first, join(f.root, "new"), "acquired");
  f.preserved();
});

function uncertain(result: LaunchResult, reread: boolean) {
  assert.equal(result.code, 1);
  assert.match(result.message, /a lease may remain/);
  assert.doesNotMatch(result.message, /Treehouse refused|requested no/);
  assert.deepEqual(result.calls, [...request(identity(first)), ...(reread ? [statusCall] : [])]);
}

const target = (path: string) => ({ path, status: "leased", lease_id: "target", lease_holder: identity(first) });
const json = (value: object) => ({ status: 0, stdout: Buffer.from(JSON.stringify(value)), stderr: Buffer.alloc(0) });
const failures = [
  "a ID mismatch", "b timeout", "c null", "d target appears", "e extra slot", "f newly leased",
  "g failed follow-up", "h empty", "h malformed", "h oversized", "i failed verification", "j wrong holder",
  "k missing ID", "l other ID", "m other holder", "n unavailable", "path mismatch", "two matches", "outside checkout",
] as const;
for (const failure of failures) test(`AC8 ${failure}`, async t => {
  const f = launchFixture(t, failure === "f newly leased" ? "in-use" : "leased");
  const grant = target(f.worktree);
  f.state.get = () => {
    const rows = f.state.entries;
    switch (failure) {
      case "a ID mismatch": rows.push({ ...grant, lease_id: "different" }); return json(grant);
      case "b timeout": return { ...refused(), error: Error("PRIVATE timeout") };
      case "c null": return { ...refused(), status: null };
      case "d target appears": rows.push(grant); break;
      case "e extra slot": rows.push({ path: f.worktree, status: "available" }); break;
      case "f newly leased": rows[0] = f.foreign; break;
      case "g failed follow-up": f.state.verificationFails = true; break;
      case "h empty": return { ...refused(), status: 0 };
      case "h malformed": return { ...refused(), status: 0, stdout: Buffer.from("{") };
      case "h oversized": return { ...refused(), status: 0, stdout: Buffer.alloc(MAX_TREEHOUSE_JSON_BYTES + 1) };
      case "i failed verification": rows.push(grant); f.state.verificationFails = true; return json(grant);
      case "j wrong holder": return json({ ...grant, lease_holder: "wrong" });
      case "k missing ID": rows.push({ ...grant, lease_id: "" }); break;
      case "l other ID": rows[0] = { ...f.foreign, lease_id: "changed" }; break;
      case "m other holder": rows[0] = { ...f.foreign, lease_holder: "changed" }; break;
      case "n unavailable": return { ...refused(), status: 127 };
      case "path mismatch": rows.push(grant); return json({ ...grant, path: f.root });
      case "two matches": rows.push(grant, { ...grant, path: f.root, lease_id: "another" }); return json(grant);
      case "outside checkout": rows.push(target(f.root)); return json(target(f.root));
    }
    return refused();
  };
  const result = await f.launch();
  uncertain(result, !/^(b |c |h |j |n )/.test(failure));
  f.preservedWork();
  if (failure === "outside checkout") assert.match(result.message, /linked checkout/);
});

test("AC4 duplicate identities stop launch before get or switch", async t => {
  const f = launchFixture(t);
  f.state.entries = [target(f.other), { ...target(f.worktree), lease_id: "another" }];
  const before = structuredClone(f.state.entries);
  const result = await f.launch();
  assert.equal(result.code, 1);
  assert.match(result.message, /More than one worktree/);
  assert.deepEqual(result.calls, [statusCall]);
  assert.deepEqual(f.state.entries, before);
  for (const path of [f.other, f.worktree]) assert.equal(git(path, "branch", "--show-current"), "");
});

for (const fault of ["missing", "empty", "lock_error", "status"]) test(`AC13 unreadable ${fault} stops both tickets and preview`, async t => {
  const f = launchFixture(t);
  if (fault === "status") f.state.fail = "status";
  else if (fault === "lock_error") f.state.entries.push({ path: f.worktree, status: "busy", lock_error: "PRIVATE" });
  else f.state.entries.push({ path: f.worktree, status: "leased", lease_holder: identity(first), ...(fault === "empty" ? { lease_id: "" } : {}) });
  const unreadable = (message: string) => {
    assert.match(message, /Treehouse was unavailable or its pool status could not be read/);
    assert.match(message, /PA requested no new lease/);
    assert.match(message, /Correction: Ask the Treehouse owner to check that Treehouse runs and pool status is readable/);
    assert.doesNotMatch(message, /may remain|Treehouse refused/);
    assert.deepEqual(f.calls, [statusCall]);
  };
  assert.throws(() => f.resolve(true), error => { unreadable(trackedWorktreeNotStarted(error)); return true; });
  for (const id of [first, second]) {
    const result = await f.launch(id);
    assert.equal(result.code, 1);
    unreadable(result.message);
  }
});

for (const fault of ["reservation", "hook interruption", "verification"] as const) {
  for (const id of [first, second]) test(`AC14 ${fault} then separate ${id} observation`, async t => {
    const f = launchFixture(t);
    const lease = target(f.worktree);
    f.state.get = () => {
      f.state.entries.push(fault === "reservation" ? { ...lease, lease_id: "" } : lease);
      if (fault === "verification") {
        f.state.verificationFails = true;
        return json(lease);
      }
      return { ...refused(), status: null, error: Error("simulated timeout") };
    };
    const initial = await f.launch();
    uncertain(initial, fault === "verification");
    assert.deepEqual(initial.rows, []);
    const retained = structuredClone(f.state.entries);
    f.state.verificationFails = false;
    f.state.get = () => f.append();
    const observed = await f.launch(id);
    if (fault === "reservation") {
      assert.equal(observed.code, 1);
      assert.deepEqual(observed.calls, [statusCall]);
      assert.match(observed.message, /PA requested no new lease.*pool status could not be read/);
    } else if (id === first) checkLaunch(observed, f.repo, id, f.worktree, "reused", false);
    else checkLaunch(observed, f.repo, id, join(f.root, "new"), "acquired");
    assert.deepEqual(f.state.entries.slice(0, retained.length), retained);
    f.preserved();
  });
}

test("AC14 independent prepared branchless binding stays single on reuse", async t => {
  const f = launchFixture(t);
  const path = join(f.root, "new");
  checkLaunch(await f.launch(), f.repo, first, path, "acquired");
  checkLaunch(await f.launch(), f.repo, first, path, "reused");
  f.preserved();
});

for (const [runtime, fault, reason] of [
  ["pi", "unreadable", /could not read the registry/],
  ["claudecode", "busy", /d-aaaaaa/],
  ["codex", "busy", /d-aaaaaa/],
  ["pi", "legacy", /start claim for d-bbbbbb/],
  ["codex", "reservation", /could not reserve/],
] as const) test(`new lease survives blocked ${runtime} background start (${fault})`, async t => {
  const f = launchFixture(t);
  f.state.holder = identity(first);
  const cwd = join(f.root, "new"), deployments = join(f.root, "deployments");
  if (fault === "reservation") writeFileSync(deployments, "occupied");
  else mkdirSync(deployments, { recursive: true });
  if (fault === "legacy") {
    const key = createHash("sha256").update(JSON.stringify([cwd, "rogue-one", "rogue-one"])).digest("hex");
    writeFileSync(join(deployments, ".start-" + key), "d-bbbbbb");
  }
  const output: string[] = [];
  const adapter: TrackedRuntime = { runtime, cli: "fixture", label: runtime, defaultModel: "fixture",
    sessionFileName: "fixture", command: assert.fail };
  const code = await runTrackedSession(["--headless", "--objective", "work", "--ticket", first, "--ticket-worktree"], adapter, {
    cwd: f.repo, worktree: { treehouse: f.deps.treehouse },
    io: { stdout: assert.fail, stderr: line => output.push(line) }, detach: assert.fail,
    runningSessions: () => {
      if (fault === "unreadable") throw new Error("PRIVATE");
      return [{ deploy_id: "d-aaaaaa", status: "running", team: "rogue-one", mode: "rogue-one", repo: cwd,
        runtime: "codex", started_at: new Date().toISOString() }];
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(f.calls, [...request(identity(first)), statusCall]);
  assert.deepEqual(f.state.entries, [f.foreign, { ...target(cwd), lease_id: "new" }]);
  f.preserved();
  assert.equal(git(cwd, "branch", "--show-current"), "");
  assert.equal(existsSync(join(worktreeReturnStateDir(), "bindings.jsonl")), false);
  assert.deepEqual(getDb().prepare("SELECT * FROM deployments").all(), []);
  assert.deepEqual(getDb().prepare("SELECT * FROM registry_events").all(), []);
  if (fault !== "reservation") assert.ok(readdirSync(deployments).every(name => name.startsWith(".start-")));
  assert.equal(output.length, 1);
  const message = output[0]!;
  assert.match(message, /Treehouse granted a new ticket lease.*a lease may remain/);
  diagnostic(message);
  assert.match(message, reason);
  assert.match(message, /Preserve the lease.*Retry only after.*admission/);
  assert.doesNotMatch(message, /nothing was recorded|requested no new lease|Treehouse refused/);
});
