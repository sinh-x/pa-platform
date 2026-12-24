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
import { createTreehousePoolFixture, POOL_SUBMODULES, type TreehousePoolFixture } from "./treehouse-pool-fixture.js";
import { MAX_TREEHOUSE_JSON_BYTES, TREEHOUSE_TIMEOUT_MS, TreehouseClient } from "../deploy/treehouse.js";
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
function preserved(before: Slot[], after: Slot[], expected: 1 | 5 = 5) {
  assert.equal(before.length, expected);
  for (const key of ["path", "lease_id", "lease_holder"] as const) {
    assert.equal(new Set(before.map(slot => slot[key])).size, expected);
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

function recorded(binary: string, env: NodeJS.ProcessEnv, args: readonly string[], cwd: string) {
  const result = spawnSync(binary, args, { cwd, env, encoding: "buffer", stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_TREEHOUSE_JSON_BYTES + 1, timeout: TREEHOUSE_TIMEOUT_MS, killSignal: "SIGKILL" });
  return { args: [...args], cwd, result };
}

function proveCapacity(call: ReturnType<typeof recorded>, repo: string) {
  assert.deepEqual(call.args, get);
  assert.equal(call.cwd, repo);
  const { status, signal, error, stdout, stderr } = call.result;
  assert.deepEqual([status, signal, error, stdout.length], [1, null, undefined, 0]);
  assert.ok(stderr.includes("all 5 worktrees are in use or dirty (max_trees = 5)"));
}

function realSlots(real: TreehousePoolFixture) {
  return real.status().map(row => {
    assert.ok(row.leased && row.leaseId && row.leaseHolder);
    assert.ok(row.path.startsWith(real.poolRoot + "/"));
    assert.equal(fs.realpathSync(row.path), row.path);
    assert.equal(git(row.path, "rev-parse", "--path-format=absolute", "--git-common-dir"), join(real.repo, ".git"));
    for (const mod of POOL_SUBMODULES) assert.equal(fs.readFileSync(join(row.path, mod, "README.md"), "utf8"), mod + "\n");
    return { path: row.path, lease_id: row.leaseId, lease_holder: row.leaseHolder, status: "leased" };
  });
}

function checkHooks(real: TreehousePoolFixture, rows: { path: string }[]) {
  const paths = fs.readFileSync(join(real.env.HOME!, "hooks.log"), "utf8").trim().split("\n");
  assert.deepEqual(paths.sort(), rows.map(row => row.path).sort());
}

function seed(real: TreehousePoolFixture, limit: number) {
  const { repo, env, origin, treehouse, poolRoot } = real;
  assert.equal(fs.realpathSync(repo), repo);
  assert.equal(env.TREEHOUSE_ROOT, poolRoot);
  assert.equal(git(repo, "remote", "get-url", "origin"), origin);
  assert.equal(git(repo, "symbolic-ref", "HEAD"), "refs/heads/develop");
  assert.equal(fs.readFileSync(join(env.XDG_CONFIG_HOME!, "treehouse/config.toml"), "utf8").split("[hooks]")[0],
    `max_trees = ${limit}\n`);
  for (const name of ["treehouse.toml", ".treehouse.toml"]) assert.ok(!fs.existsSync(join(repo, name)));
  assert.deepEqual(real.status(), []);
  const grants = Array.from({ length: 5 }, (_, i) =>
    treehouse.getLease(repo, `pa:${project}:MVM-${340 + i}`, { noFetch: true }));
  const rows = realSlots(real);
  assert.equal(rows.length, 5);
  checkHooks(real, rows);
  for (const { path, leaseId, leaseHolder } of grants) {
    assert.ok(rows.some(row => row.path === path && row.lease_id === leaseId && row.lease_holder === leaseHolder));
    fs.writeFileSync(join(path, "keep"), path);
  }
  return rows;
}

function treehouseBinary() {
  const dir = process.env.PATH?.split(":").find(path => path.startsWith("/") && fs.existsSync(join(path, "treehouse")));
  assert.ok(dir, "Treehouse 3.1.8 required on PATH");
  return fs.realpathSync(join(dir, "treehouse"));
}

function fixture(t: TestContext, limit: number, match = false, native = false, stubSlots: 1 | 5 = 5) {
  const saved = process.env;
  const binary = native ? treehouseBinary() : "";
  const real = native ? createTreehousePoolFixture({ binary, maxTrees: limit, traceHooks: true }) : undefined;
  const root = real?.dir ?? fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "pa-codex-pool-"));
  closeDb();
  t.after(() => {
    closeDb();
    process.env = saved;
    if (real) return real.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const teams = join(root, "teams"), repo = real?.repo ?? join(root, project);
  process.env = { PATH: saved.PATH, HOME: root, XDG_CONFIG_HOME: root, ...real?.env, TMPDIR: root,
    GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", PA_PLATFORM_HOME: root, PA_PLATFORM_CONFIG: root,
    PA_PLATFORM_TEAMS: teams, PA_PLATFORM_SKILLS: join(root, "skills"), PA_PLATFORM_DATA: join(root, "data"),
    PA_AI_USAGE_HOME: root, PA_REGISTRY_DB: join(root, "registry.db"), NO_COLOR: "1" };
  const deployments = getDeploymentsDir(), bindings = join(worktreeReturnStateDir(), "bindings.jsonl");
  for (const path of [getTicketsDir(), getRegistryDbPath(), deployments, bindings, repo, teams]) {
    assert.ok(path.startsWith(root + "/"));
  }
  fs.writeFileSync(join(root, "config.yaml"), "defaults:\n  codex_model: fixture\n");
  fs.mkdirSync(teams);
  fs.mkdirSync(deployments);
  if (!real) {
    fs.mkdirSync(repo);
    git(repo, "init", "-b", "develop");
    git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Fixture");
  }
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

  const pool = real ? seed(real, limit) : Array.from({ length: stubSlots }, (_, i) => {
    const path = join(root, String(i + 1));
    git(repo, "worktree", "add", ...(i % 2 ? ["-b", "slot-" + i] : ["--detach"]), path);
    fs.writeFileSync(join(path, "keep"), path);
    return { path, status: "leased", lease_id: "lease-" + i,
      lease_holder: match && i === 1 ? holder : `pa:${project}:MVM-${340 + i}` };
  });
  const slots = (rows = pool) => rows.map(row => ({ ...row, ...observe(row.path) }));
  const primary = observe(repo), originals = slots();
  assert.equal(primary.branch, "refs/heads/develop");
  if (real) {
    preserved(originals, originals);
    t.diagnostic(`Setup v3.1.8 at ${repo}, max_trees=${limit}, five no-fetch grants and hooks: ${pool.map(row => row.lease_holder)}`);
  }
  const calls: string[][] = [];
  const sixth = join(root, "6");
  const trace: ReturnType<typeof recorded>[] = [];
  const runNative = (args: readonly string[], cwd: string) => recorded(binary, real!.env, args, cwd);
  const treehouse = new TreehouseClient({ protocol: "validated-json", run(args, cwd) {
    calls.push([...args]);
    assert.equal(cwd, repo);
    if (real) {
      const call = runNative(args, cwd);
      trace.push(call);
      return call.result;
    }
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
    const rows = real ? realSlots(real) : pool;
    if (real) {
      checkHooks(real, rows);
      t.diagnostic(JSON.stringify({ launch: trace.map(({ args, result }) => ({
        args, exit: result.status, signal: result.signal, runnerError: Boolean(result.error), stdoutBytes: result.stdout.length,
      })), hooks: rows.length }));
    }
    preserved(originals, slots(rows.filter(row => row.lease_holder !== holder || match)), real ? 5 : stubSlots);
    return rows;
  };
  return { repo, deployments, bindings, pool, originals, calls, starts, commands, out, err,
    worktree, snapshot, launch, verify, trace, runNative };
}

for (const native of [false, true]) test(`${native ? "AC2(c) real" : "AC2(b) simulated"} Codex Manager grants slot six at 22 and preserves five leases`, async t => {
  const f = fixture(t, 22, false, native);
  assert.equal(await f.launch(argv), 0, f.err.join("\n"));
  assert.deepEqual(f.calls.slice(0, 3), [status, get, status]);
  for (const call of f.calls.slice(3)) assert.deepEqual(call, status);
  const rows = f.verify();
  assert.equal(rows.length, 6);
  const [grant] = rows.filter(row => row.lease_holder === holder);
  assert.ok(grant && !f.originals.some(row => row.path === grant.path || row.lease_id === grant.lease_id));
  const sixth = grant.path;
  assert.deepEqual(f.starts, [sixth]);
  assert.equal(f.commands.length, 1);
  const launch = f.commands[0]!;
  assert.equal(launch.request.model, "fixture");
  const [start] = getDeploymentEvents(launch.deploymentId);
  assert.deepEqual([start?.repo, start?.repo_root, start?.worktree_root], [sixth, f.repo, sixth]);
  assert.ok(f.out.some(line => line.startsWith("Worktree: " + sixth) && line.includes("acquired")));
  assert.match(fs.readFileSync(launch.primerPath, "utf8"), /Ticket worktree: acquired/);
  assert.doesNotMatch(f.err.join("\n"), /binding/);
  assert.deepEqual(parseWorktreeBindings(fs.readFileSync(f.bindings, "utf8")),
    [{ repoKey: project, ticket, path: sixth, leaseId: grant.lease_id, leaseHolder: holder }]);
  assert.equal(git(sixth, "rev-parse", "--show-toplevel"), sixth);
  assert.equal(git(sixth, "rev-parse", "HEAD"), git(f.repo, "rev-parse", "HEAD"));
});

test("AC15 comparison rejects substituted path and moved slot 3 HEAD independently", t => {
  const { originals } = fixture(t, 22);
  for (const key of ["path", "head"] as const) {
    const changed = structuredClone(originals);
    changed[2]![key] = key === "path" ? changed[2]!.path + "-other" : "0".repeat(40);
    assert.throws(() => preserved(originals, changed), assert.AssertionError);
  }
});

async function observeEffects(t: TestContext, action: () => Promise<void>) {
  const writes = t.mock.method(fs, "writeFileSync");
  const directories = t.mock.method(fs, "mkdirSync");
  const sql = t.mock.method(getDb(), "prepare");
  syncBuiltinESMExports();
  try {
    await action();
  } finally {
    sql.mock.restore();
    directories.mock.restore();
    writes.mock.restore();
    syncBuiltinESMExports();
  }
  for (const call of sql.mock.calls) assert.match(String(call.arguments[0]), /^\s*SELECT\b/i);
  return { writes, directories };
}

for (const [limit, match, native, count] of [
  [22, false, false, 5], [5, false, false, 5], [5, true, false, 5],
  [22, false, true, 5], [5, false, true, 5], [22, false, false, 1],
] as const) {
  for (const full of [false, true]) test(`AC5 ${native ? "real" : "stub"} ${full ? "Codex Manager" : "selector"} preview at ${limit}, match=${match}, leases=${count}`, async t => {
    const f = fixture(t, limit, match, native, count);
    assert.equal(f.pool.length, count);
    assert.ok(f.pool.every(row => row.status === "leased"));
    assert.equal(f.pool.filter(row => row.lease_holder === holder).length, match ? 1 : 0);
    const cwd = match ? f.pool[1]!.path : f.repo;
    const before = f.snapshot();
    const { writes, directories } = await observeEffects(t, async () => {
      if (full) assert.equal(await f.launch([...argv, "--dry-run"]), 0, f.err.join("\n"));
      else {
        const result = resolveTrackedWorktree({ cwd: f.repo, ticket, dryRun: true, env: process.env }, f.worktree);
        assert.equal(result.kind, match ? "reused" : "would-acquire");
        assert.equal(result.kind === "would-acquire" ? result.repoRoot : result.cwd, cwd);
      }
    });
    const after = f.snapshot();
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
    assert.equal(f.verify().length, count);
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

test("AC7(b) real Codex Manager refusal at 5 with private AC16 capacity proof", async t => {
  const f = fixture(t, 5, false, true);
  const before = f.snapshot();
  const { writes, directories } = await observeEffects(t, async () => {
    assert.equal(await f.launch(argv), 1);
  });
  const after = f.snapshot();
  assert.deepEqual(f.calls, [status, get, status]);
  proveCapacity(f.trace[1]!, f.repo);
  assert.deepEqual([writes.mock.callCount(), directories.mock.callCount()], [0, 0]);
  assert.deepEqual(after, before);
  assert.equal(f.verify().length, 5);
  assert.deepEqual([f.starts, f.commands], [[], []]);
  assert.equal(f.err.length, 1);
  const message = f.err[0]!;
  assert.ok(message.length <= 2000);
  assert.match(message, /^Session not started: no runtime process or deployment record was created\./);
  for (const label of ["Condition:", "Source:", "Reason:", "Correction:", "Resume Action:"])
    assert.equal(message.split(label).length, 2);
  assert.match(message, /PA requested a ticket worktree.*Treehouse refused.*same slots and leases.*no lease for this ticket.*cause is unknown/s);
  assert.match(message, /Ask the repository and Treehouse owners.*Impact: none.*Actor: operator.*Approval: none to ask.*Prerequisite: preserve.*Retry only after.*checks admission and worktree selection again/s);
  assert.doesNotMatch([...f.out, message].join("\n"), /in use or dirty|max_trees|treehouse\.toml|\x1b/i);
});

test("AC16 wrong option in a fresh real pool cannot prove capacity", t => {
  const f = fixture(t, 5, false, true);
  const invalid = f.runNative([...get, "--invalid-option"], f.repo);
  assert.equal(invalid.result.error, undefined);
  assert.equal(invalid.result.signal, null);
  assert.ok(invalid.result.status && invalid.result.status > 0);
  assert.ok(invalid.result.stderr.includes("--invalid-option"));
  assert.throws(() => proveCapacity(invalid, f.repo), assert.AssertionError);
  assert.throws(() => proveCapacity({ ...invalid, args: get }, f.repo), assert.AssertionError);
  assert.equal(f.verify().length, 5);
});
