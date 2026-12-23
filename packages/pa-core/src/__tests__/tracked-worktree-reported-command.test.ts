import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runTrackedSession, type TrackedLaunch, type TrackedRuntime } from "../deploy/tracked-run.js";
import { resolveTrackedWorktree } from "../deploy/tracked-worktree.js";
import { TreehouseClient } from "../deploy/treehouse.js";
import { getDeploymentsDir, getRegistryDbPath, getTicketsDir } from "../paths.js";
import { closeDb, getDb, getDeploymentEvents } from "../registry/index.js";
import { TicketStore } from "../tickets/store.js";
import { parseWorktreeBindings, worktreeReturnStateDir } from "../worktree-return/state.js";

const project = "andafit-movement", ticket = "MVM-351", holder = `pa:${project}:${ticket}`;
const argv = ["--team", "builder", "--mode", "manager", "--ticket", ticket, "--ticket-worktree"];
const status = ["status", "--json"];
const get = ["get", "--lease", "--lease-holder", holder, "--json", "--no-fetch"];

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function observe(path: string) {
  assert.equal(fs.realpathSync(path), path);
  const ref = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: path, encoding: "utf8" });
  assert.ok(ref.status === 0 || ref.status === 1);
  return { path, branch: ref.status === 1 ? "detached" : ref.stdout.trim(),
    head: git(path, "rev-parse", "--verify", "HEAD"), refs: git(path, "show-ref"),
    work: git(path, "status", "--porcelain"), sentinel: fs.readFileSync(join(path, "keep"), "utf8") };
}

type Slot = ReturnType<typeof observe> & { lease_id: string; lease_holder: string };
function preserved(before: Slot[], after: Slot[]) {
  assert.equal(before.length, 5);
  for (const key of ["path", "lease_id", "lease_holder"] as const) {
    assert.equal(new Set(before.map(slot => slot[key])).size, 5);
  }
  for (const slot of before) assert.deepEqual(after.filter(other => other.lease_id === slot.lease_id), [slot]);
}

function files(root: string) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, encoding: "utf8" }).map(name => {
    const path = join(root, name);
    const stat = fs.lstatSync(path);
    assert.ok(stat.isDirectory() || stat.isFile());
    return [path, stat.isDirectory() ? "directory" : createHash("sha256").update(fs.readFileSync(path)).digest("hex")];
  }));
}

function fixture(t: TestContext, limit: number, match = false) {
  const saved = process.env;
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "pa-codex-pool-"));
  closeDb();
  t.after(() => {
    closeDb();
    process.env = saved;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const teams = join(root, "teams"), repo = join(root, project);
  process.env = { PATH: saved.PATH, NO_COLOR: "1", HOME: root, TMPDIR: root, XDG_CONFIG_HOME: root,
    GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root,
    PA_PLATFORM_TEAMS: teams, PA_PLATFORM_SKILLS: join(root, "skills"), PA_PLATFORM_DATA: join(root, "data"),
    PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db") };
  const deployments = getDeploymentsDir(), bindings = join(worktreeReturnStateDir(), "bindings.jsonl");
  for (const path of [getTicketsDir(), getRegistryDbPath(), deployments, bindings, repo, teams]) {
    assert.ok(path.startsWith(root + "/"));
  }
  fs.writeFileSync(join(root, "config.yaml"), "defaults:\n  codex_model: fixture\n");
  fs.mkdirSync(teams);
  fs.mkdirSync(deployments);
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "develop");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Fixture");
  fs.writeFileSync(join(repo, "keep"), "primary");
  fs.writeFileSync(join(teams, "builder.yaml"), JSON.stringify({ name: "builder", objective: "Fixture",
    agents: [], default_mode: "manager", deploy_modes: [{ id: "manager" }] }));
  fs.writeFileSync(join(root, "repos.yaml"), JSON.stringify({ repos: { [project]: { path: repo, prefix: "MVM",
    develop_branch: "develop", feature_branch_pattern: "feature/<ticket>-<topic>" } } }));
  const store = new TicketStore();
  assert.equal(store.get(ticket), undefined);
  fs.writeFileSync(join(getTicketsDir(), "counter.json"), '{"MVM":350}');
  const subject = store.create({ project, title: "Fixture", summary: "Fixture", description: "",
    status: "implementing", priority: "high", type: "feature", assignee: "builder", estimate: "M",
    from: "", to: "", tags: [], blockedBy: [], doc_refs: [], comments: [] }, "test");
  assert.equal(subject.id, ticket);
  assert.deepEqual(subject.linkedBranches, []);

  const pool = Array.from({ length: 5 }, (_, i) => {
    const path = join(root, String(i + 1));
    git(repo, "worktree", "add", ...(i % 2 ? ["-b", "slot-" + i] : ["--detach"]), path);
    fs.writeFileSync(join(path, "keep"), path);
    return { path, status: "leased", lease_id: "lease-" + i,
      lease_holder: match && i === 1 ? holder : `pa:${project}:MVM-${340 + i}` };
  });
  const slots = () => pool.filter(row => row.lease_id !== "new").map(row => ({ ...row, ...observe(row.path) }));
  const primary = observe(repo), originals = slots();
  assert.equal(primary.branch, "refs/heads/develop");
  const calls: string[][] = [];
  const sixth = join(root, "6");
  const treehouse = new TreehouseClient({ protocol: "validated-json", run(args, cwd) {
    calls.push([...args]);
    assert.equal(cwd, repo);
    const ok = (value: object) => ({ status: 0, stdout: Buffer.from(JSON.stringify(value)), stderr: Buffer.alloc(0) });
    if (args[0] === "status") return ok(pool);
    assert.deepEqual(args, get);
    assert.ok(pool.length < limit);
    git(repo, "worktree", "add", "--detach", sixth);
    const grant = { path: sixth, lease_id: "new", lease_holder: holder };
    pool.push({ ...grant, status: "leased" });
    return ok(grant);
  } });
  const worktree = { treehouse, ticket: (id: string) => store.get(id) };
  const db = getDb();
  const snapshot = () => ({
    changes: db.prepare("SELECT total_changes()").get(),
    deployments: db.prepare("SELECT * FROM deployments").all(),
    events: db.prepare("SELECT * FROM registry_events").all(),
    pool: structuredClone(pool), files: files(root),
  });
  const starts: string[] = [], commands: TrackedLaunch[] = [], out: string[] = [], err: string[] = [];
  const runtime: TrackedRuntime = { runtime: "codex", cli: "pa", label: "Codex", defaultModel: "fixture",
    sessionFileName: "session.txt", command(input) {
      commands.push(input);
      return { binary: "fixture", args: ["fixture argument"] };
    } };
  const launch = (args: string[]) => runTrackedSession(args, runtime, { cwd: repo, worktree,
    io: { stdout: line => out.push(line), stderr: line => err.push(line) },
    run: async (_, _args, opts) => { starts.push(opts.cwd); return { exitCode: 0 }; } });
  const verify = () => {
    assert.deepEqual(observe(repo), primary);
    preserved(originals, slots());
  };
  return { repo, deployments, bindings, pool, originals, sixth, calls, starts, commands, out, err,
    worktree, snapshot, launch, verify };
}

test("AC2(b) simulated Codex Manager grants slot six at 22 and preserves five leases", async t => {
  const f = fixture(t, 22);
  assert.equal(await f.launch(argv), 0, f.err.join("\n"));
  assert.deepEqual(f.calls.slice(0, 3), [status, get, status]);
  for (const call of f.calls.slice(3)) assert.deepEqual(call, status);
  assert.deepEqual(f.starts, [f.sixth]);
  assert.equal(f.commands.length, 1);
  const launch = f.commands[0]!;
  assert.equal(launch.request.model, "fixture");
  const [start] = getDeploymentEvents(launch.deploymentId);
  assert.deepEqual([start?.repo, start?.repo_root, start?.worktree_root], [f.sixth, f.repo, f.sixth]);
  assert.ok(f.out.some(line => line.startsWith("Worktree: " + f.sixth) && line.includes("acquired")));
  assert.match(fs.readFileSync(launch.primerPath, "utf8"), /Ticket worktree: acquired/);
  assert.doesNotMatch(f.err.join("\n"), /binding/);
  assert.deepEqual(parseWorktreeBindings(fs.readFileSync(f.bindings, "utf8")),
    [{ repoKey: project, ticket, path: f.sixth, leaseId: "new", leaseHolder: holder }]);
  assert.equal(f.pool.length, 6);
  assert.deepEqual(f.pool[5], { path: f.sixth, lease_id: "new", lease_holder: holder, status: "leased" });
  assert.equal(git(f.sixth, "rev-parse", "--show-toplevel"), f.sixth);
  assert.equal(git(f.sixth, "rev-parse", "HEAD"), git(f.repo, "rev-parse", "HEAD"));
  f.verify();
});

test("AC15 comparison rejects substituted path and moved slot 3 HEAD independently", t => {
  const { originals } = fixture(t, 22);
  for (const key of ["path", "head"] as const) {
    const changed = structuredClone(originals);
    changed[2]![key] = key === "path" ? changed[2]!.path + "-other" : "0".repeat(40);
    assert.throws(() => preserved(originals, changed), assert.AssertionError);
  }
});

for (const [limit, match] of [[22, false], [5, false], [5, true]] as const) {
  for (const full of [false, true]) test(`AC5 ${full ? "Codex Manager" : "selector"} preview at ${limit}, match=${match}`, async t => {
    const f = fixture(t, limit, match);
    const cwd = match ? f.pool[1]!.path : f.repo;
    const before = f.snapshot();
    const writes = t.mock.method(fs, "writeFileSync");
    const directories = t.mock.method(fs, "mkdirSync");
    const sql = t.mock.method(getDb(), "prepare");
    syncBuiltinESMExports();
    try {
      if (full) assert.equal(await f.launch([...argv, "--dry-run"]), 0, f.err.join("\n"));
      else {
        const result = resolveTrackedWorktree({ cwd: f.repo, ticket, dryRun: true, env: process.env }, f.worktree);
        assert.equal(result.kind, match ? "reused" : "would-acquire");
        assert.equal(result.kind === "would-acquire" ? result.repoRoot : result.cwd, cwd);
      }
    } finally {
      sql.mock.restore();
      directories.mock.restore();
      writes.mock.restore();
      syncBuiltinESMExports();
    }
    const after = f.snapshot();
    for (const call of sql.mock.calls) assert.match(String(call.arguments[0]), /^\s*SELECT\b/i);
    assert.deepEqual(directories.mock.calls.map(call => call.arguments[0]),
      full ? [f.deployments, f.commands[0]!.deployDir] : []);
    assert.deepEqual(f.calls, [status]);
    assert.deepEqual(f.starts, []);
    assert.equal(f.commands.length, full ? 1 : 0);
    assert.deepEqual(f.err, []);
    assert.deepEqual(writes.mock.calls.map(call => call.arguments[0]), f.commands.map(cmd => cmd.primerPath));
    if (full) {
      const launch = f.commands[0]!;
      assert.equal(launch.cwd, cwd);
      assert.equal(launch.request.model, "fixture");
      assert.equal(launch.deployDir, join(f.deployments, launch.deploymentId));
      assert.equal(launch.primerPath, join(launch.deployDir, "primer.md"));
      const primer = fs.readFileSync(launch.primerPath, "utf8");
      assert.ok(primer.includes("Ticket: " + ticket) && primer.includes("Working directory: " + cwd));
      assert.ok(primer.includes("Ticket worktree: would " + (match ? "reuse" : "acquire")));
      before.files[launch.deployDir] = "directory";
      before.files[launch.primerPath] = createHash("sha256").update(primer).digest("hex");
    }
    assert.deepEqual(after, before);
    f.verify();
    if (!full) return;
    const output = f.out.join("\n");
    assert.ok(output.includes(`Would run in ${cwd}:\n  codex "fixture argument"\nPrimer: ${f.commands[0]!.primerPath}`));
    if (match) assert.match(output, /would reuse; no branch switched/);
    else assert.match(output, /^Worktree: would ask Treehouse for a worktree\. This preview requested none\. The primary repository stands in for the unassigned path\.$/m);
    assert.match(output, /No session started or was registered\. PA saved the preview primer\./);
    assert.doesNotMatch(output, /free worktree|nothing was started or recorded|no files were written/i);
  });
}

test("generic Codex preview retains the existing summary and command display", async t => {
  const f = fixture(t, 22);
  assert.equal(await f.launch([...argv.slice(0, -1), "--dry-run"]), 0);
  assert.deepEqual([f.calls, f.starts], [[], []]);
  assert.match(f.out.join("\n"), /Dry run: nothing was started or recorded\.[\s\S]*codex "fixture argument"/);
});
