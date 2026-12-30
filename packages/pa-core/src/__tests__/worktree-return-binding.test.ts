import { writeRogueOne } from "./tracked-launch-fixture.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runWorktreeReturnCommand } from "../cli/commands/worktree-return.js";
import { PA_HEADLESS_SUPERVISOR_ENV, runTrackedSession, type TrackedRunner, type TrackedRuntime } from "../deploy/tracked-run.js";
import { assertUnmanagedOperator } from "../operator-origin.js";
import { closeDb, queryDeploymentStatus } from "../registry/index.js";
import { classifyShellCommand } from "../safety-policy.js";
import { TicketStore } from "../tickets/store.js";
import { runAdoptCommand } from "../worktree-return/adopt.js";
import { recordBinding } from "../worktree-return/binding.js";
import { readWorktreeBindings, worktreeReturnStateDir } from "../worktree-return/state.js";
import { fixtureOwner } from "./tracked-hooks-owner.js";
import { createTreehousePoolFixture, fixtureObserver, overlapDirectoryWriter } from "./treehouse-pool-fixture.js";

const repoKey = "fixture", ticket = "TST-001", branch = "feature/TST-001-work";
function fixture(t: TestContext) {
  const pool = createTreehousePoolFixture();
  const saved = process.env;
  process.env = { ...pool.env, PA_PLATFORM_TEAMS: writeRogueOne(pool.dir), PA_PLATFORM_CONFIG: pool.dir, PA_AI_USAGE_HOME: pool.dir,
    PA_PLATFORM_DATA: join(pool.dir, "data"), PA_REGISTRY_DB: join(pool.dir, "registry.db") };
  t.after(() => { closeDb(); process.env = saved; pool.cleanup(); });
  writeFileSync(join(pool.dir, "repos.yaml"), `repos:\n  fixture:\n    path: ${pool.repo}\n    prefix: TST\n    develop_branch: develop\n    feature_branch_pattern: "feature/<ticket>-<topic>"\n`);
  const store = new TicketStore();
  const subject = store.create({ project: repoKey, title: "Fixture", summary: "Fixture", description: "",
    status: "implementing", priority: "high", type: "feature", assignee: "builder", estimate: "M",
    from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
  assert.equal(subject.id, ticket);
  const file = join(worktreeReturnStateDir(), "bindings.jsonl");
  const adapter: TrackedRuntime = { runtime: "claudecode", cli: "cpa", label: "test", defaultModel: "fixture",
    sessionFileName: "session.txt", command: () => ({ binary: "fixture", args: [] }) };
  const err: string[] = [], out: string[] = [];
  const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) };
  const worktree = { treehouse: pool.treehouse };
  const run = (child: (cwd: string) => number) => runTrackedSession(["--ticket", ticket, "--ticket-worktree"], adapter,
    { cwd: pool.repo, worktree, io, run: async (_, _args, opts) => ({ exitCode: child(opts.cwd) }) });
  return { pool, store, file, run, err, out, io, worktree, adapter };
}

test("V6 tracked acquisition, later feature branch and idempotent reuse", async t => {
  const { run, pool, store, file, err } = fixture(t);
  assert.equal(pool.returnConditionally(pool.lease("TST-900")), "released");
  assert.equal(await run(cwd => {
    const lease = pool.status().find(row => row.path === cwd)!;
    assert.deepEqual(readWorktreeBindings(), [{ repoKey, ticket, path: cwd, leaseHolder: lease.leaseHolder, leaseId: lease.leaseId }]);
    pool.git(["checkout", "-qb", branch], cwd);
    return 0;
  }), 0, err.join("\n"));
  assert.equal(store.get(ticket)?.linkedBranches[0]?.branch, branch, err.join("\n"));
  assert.equal(readWorktreeBindings()[0]?.branch, branch);
  const bytes = readFileSync(file);
  assert.equal(await run(() => 0), 0);
  assert.deepEqual(readFileSync(file), bytes);
  assert.equal(bytes.toString().trim().split("\n").length, 2);
  assert.doesNotMatch(err.join(" "), /binding/);
});

test("a binding append survives brief contention from another process", async t => {
  const { pool, worktree } = fixture(t);
  const lease = { ...pool.lease(ticket), repoKey, ticket };
  mkdirSync(worktreeReturnStateDir(), {recursive: true});
  await overlapDirectoryWriter(worktreeReturnStateDir(), () => recordBinding(lease, "start", pool.env, worktree));
  assert.equal(readWorktreeBindings()[0]?.leaseId, lease.leaseId);
});

test("V6 successor and unsafe storage cannot redirect writes or change child status", async t => {
  const { run, pool, store, file, err, worktree } = fixture(t);
  const lease = { ...pool.lease(ticket), repoKey, ticket };
  assert.throws(() => recordBinding({ ...lease, leaseId: "old" }, "start", pool.env, worktree));
  assert.equal(existsSync(file), false);
  mkdirSync(worktreeReturnStateDir(), { recursive: true });
  const target = join(pool.dir, "sentinel");
  symlinkSync(target, file);
  assert.equal(await run(() => 17), 17);
  assert.match(err.join(" "), /Launch continues/);
  assert.equal(existsSync(target), false);
  assert.equal(store.get(ticket)?.linkedBranches.length, 0);
});

test("V6 exit refuses a conflicting ticket link and keeps the original outcome", async t => {
  const { run, pool, store, err } = fixture(t);
  assert.equal(pool.returnConditionally(pool.lease("TST-900")), "released");
  assert.equal(await run(cwd => {
    pool.git(["checkout", "-qb", branch], cwd);
    store.update(ticket, { add_linked_branch: { repo: repoKey, branch: branch + "-other" } }, "fixture");
    return 19;
  }), 19);
  assert.match(err.join(" "), /final branch binding/);
  assert.equal(readWorktreeBindings()[0]?.branch, undefined);
  assert.equal(store.get(ticket)?.linkedBranches[0]?.branch, branch + "-other");
});

test("AC2.3 reuse cannot silently adopt a previously unbound lease", async t => {
  const { pool, run, file, err, store } = fixture(t);
  const lease = pool.lease(ticket);
  pool.git(["checkout", "-qb", branch], lease.path);
  assert.equal(await run(() => 0), 0);
  assert.equal(existsSync(file), false);
  assert.equal(store.get(ticket)?.linkedBranches.length, 0);
  assert.match(err.join(" "), /could not verify the saved lease binding/);
});

test("V6 adoption needs two qualified observations, exact operator approval and the original lease", async t => {
  const { pool, store, io, err, out, worktree, file } = fixture(t);
  const lease = pool.lease(ticket);
  pool.git(["checkout", "-qb", branch], lease.path);
  const observer = fixtureObserver(pool, [{ ...lease, leased: true, processes: 0, state: "leased" }]);
  let selection = observer.install("process.exit(1)");
  const load = () => ({ repoKey, repoRoot: pool.repo, targetBranch: "develop", bindings: [], manifest: [], selection,
    ticketStatus: () => "implementing", registry: () => ({ kind: "clear" as const, owners: [] }) });
  let approved = false, display = "", replace = false;
  const adopt = () => runAdoptCommand(["--ticket", ticket], io, load, {
    assertAvailable() {}, display(message) { display = message; },
    async confirm(_, expected) {
      assert.equal(expected, ticket);
      if (replace) selection = observer.install('snapshot.slots[0].leaseId = "successor"; process.stdout.write(JSON.stringify(snapshot))');
      return approved;
    },
  }, worktree);
  assert.equal(await adopt(), 1);
  assert.equal(display, "");
  selection = observer.install();
  assert.equal(await adopt(), 1);
  assert.ok(display.includes(lease.path) && display.includes(branch) && display.includes("Nothing is returned"), err.join("\n"));
  assert.ok(!display.includes(lease.leaseId));
  assert.equal(existsSync(file), false);
  approved = true;
  replace = true;
  assert.equal(await adopt(), 1);
  assert.equal(existsSync(file), false);
  assert.equal(store.get(ticket)?.linkedBranches.length, 0);
  replace = false;
  selection = observer.install();
  assert.equal(await adopt(), 0, err.join("\n"));
  assert.equal(out.length, 1);
  assert.equal(readWorktreeBindings()[0]?.leaseId, lease.leaseId);
  assert.equal(store.get(ticket)?.linkedBranches[0]?.branch, branch);
});

test("managed origin blocks adoption even with a terminal that could confirm", async t => {
  const { io, file } = fixture(t);
  process.env.PA_DEPLOYMENT_ID = "d-aaaaaa";
  let checked = false;
  const result = await runAdoptCommand(["--ticket", ticket], io, () => assert.fail(), {
    assertAvailable() { checked = true; assertUnmanagedOperator(); },
    display() { assert.fail(); }, async confirm() { assert.fail(); },
  });
  assert.ok(checked);
  assert.equal(result, 1);
  assert.equal(existsSync(file), false);
});

test("V6 agent and noninteractive calls cannot adopt or bypass confirmation", async () => {
  for (const cli of ["cpa", "ppa", "pa", "cxpa"]) {
    assert.equal(classifyShellCommand(`${cli} worktree-return adopt --ticket TST-001`).allowed, false);
    for (const args of [["--ticket", ticket], ["--ticket", ticket, "--yes"], ["--ticket", "bad\nsecret"]]) {
      const err: string[] = [];
      assert.equal(await runWorktreeReturnCommand(["adopt", ...args], { stdout: () => assert.fail(), stderr: s => err.push(s) }, cli), 1);
      const text = err.join("\n");
      assert.ok(text.length <= 2000 && !text.includes("secret"));
      for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"]) assert.equal(text.split(label).length, 2);
    }
  }
});

for (const mode of ["interactive", "headless", "changed release"] as const) {
  test("one launch holds a selected hook release and a worktree lease: " + mode, async t => {
    const { adapter, pool, store, io, err, worktree, file } = fixture(t);
    assert.equal(pool.returnConditionally(pool.lease("TST-900")), "released");
    const base = fixtureOwner(pool.dir);
    let held = 0;
    const count = <T extends { dispose(): void }>(release: T) => { held++; return { ...release, dispose() { held--; } }; };
    const releaseOwner = Object.assign(() => count(base()), base, {
      claim(launch: string, digest: string) {
        const claimed = base.claim(launch, digest);
        return { ...claimed, lease: count(claimed.lease) };
      },
    });
    let child: { cwd: string; duties?: string; bindings: ReturnType<typeof readWorktreeBindings> } | undefined;
    const run: TrackedRunner = async (_, _args, { cwd, env }) => {
      child = { cwd, duties: env.PA_HOOK_DUTIES, bindings: readWorktreeBindings() };
      assert.equal(held, 1);
      assert.equal(queryDeploymentStatus(env.PA_DEPLOYMENT_ID!)?.status, "running");
      pool.git(["checkout", "-qb", branch], cwd);
      return { exitCode: 0 };
    };
    const deps = { cwd: pool.repo, worktree, io, releaseOwner, run };
    const args = ["--objective", "fixture", "--ticket", ticket, "--ticket-worktree"];
    let result: number;
    if (mode === "interactive") result = await runTrackedSession(args, adapter, deps);
    else {
      let env: NodeJS.ProcessEnv = {};
      const launch = await runTrackedSession(["--headless", ...args], adapter, { ...deps, runningSessions: () => [], detach: async opts => {
        env = { ...opts.env, [PA_HEADLESS_SUPERVISOR_ENV]: opts.deploymentId };
        return true;
      } });
      assert.equal(launch, 0, err.join("\n"));
      const path = join(env.PA_DEPLOYMENT_DIR!, "headless-launch.json");
      const record = JSON.parse(readFileSync(path, "utf8"));
      assert.match(record.release, /^[0-9a-f]{64}$/);
      assert.equal(record.lease.leaseId, readWorktreeBindings()[0]?.leaseId);
      if (mode === "changed release") writeFileSync(path, JSON.stringify({ ...record, release: "0".repeat(64) }));
      result = await runTrackedSession([], adapter, { ...deps, env });
    }
    assert.equal(held, 0);
    const [binding, ...others] = readWorktreeBindings();
    const lease = pool.status().find(row => row.path === binding?.path);
    assert.ok(binding && lease?.leaseId);
    assert.deepEqual(others, []);
    assert.deepEqual([binding.ticket, binding.leaseId, binding.leaseHolder], [ticket, lease.leaseId, lease.leaseHolder]);
    const saved = readFileSync(file, "utf8").trim().split("\n").length;
    if (mode === "changed release") {
      assert.deepEqual([result, child, binding.branch, saved], [1, undefined, undefined, 1]);
      return;
    }
    assert.equal(result, 0, err.join("\n"));
    assert.equal(child?.cwd, binding.path);
    assert.ok(child.duties?.split(",").includes("claudecode.tool-check"));
    // The lease was saved before the child started. The exit adds its branch.
    assert.deepEqual(child.bindings.map(item => [item.leaseId, item.branch]), [[lease.leaseId, undefined]]);
    assert.deepEqual([binding.branch, saved], [branch, 2]);
    assert.equal(store.get(ticket)?.linkedBranches[0]?.branch, branch);
    assert.doesNotMatch(err.join(" "), /could not verify|unavailable/);
  });
}

for (const tampered of [false, true]) {
  test("V6 headless lease handoff " + (tampered ? "rejects a changed path" : "records the exit branch"), async t => {
    const { adapter, pool, store, io, err, worktree, file } = fixture(t);
    assert.equal(pool.returnConditionally(pool.lease("TST-900")), "released");
    let env: NodeJS.ProcessEnv = {};
    const launch = await runTrackedSession(["--headless", "--objective", "fixture", "--ticket", ticket, "--ticket-worktree"],
      adapter, { cwd: pool.repo, worktree, io, runningSessions: () => [], detach: async opts => {
        env = { ...opts.env, [PA_HEADLESS_SUPERVISOR_ENV]: opts.deploymentId };
        return true;
      } });
    assert.equal(launch, 0, err.join("\n"));
    const before = readFileSync(file);
    const path = join(env.PA_DEPLOYMENT_DIR!, "headless-launch.json");
    const record = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(record.lease.ticket, ticket);
    if (tampered) {
      record.lease.path += "-other";
      writeFileSync(path, JSON.stringify(record));
    }
    let ran = false;
    const result = await runTrackedSession([], adapter, {env, io, worktree, run: async (_, _args, opts) => {
      ran = true;
      pool.git(["checkout", "-qb", branch], opts.cwd);
      return {exitCode: 0};
    }});
    assert.equal(result, tampered ? 1 : 0, err.join("\n"));
    assert.equal(ran, !tampered);
    if (tampered) assert.deepEqual(readFileSync(file), before);
    assert.equal(store.get(ticket)?.linkedBranches[0]?.branch, tampered ? undefined : branch, err.join("\n"));
    assert.equal(readWorktreeBindings()[0]?.branch, tampered ? undefined : branch);
  });
}
