// PAP-433 P1 repair (review d-55f592): exact ignored-path coverage, physical
// checkout authentication, vetted read environment (no tracing, redirects,
// includes or lazy fetch), branch ref locks, ownership observations and
// bounded no-follow state reads. Disposable Treehouse pool and temp files only.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { TreehouseLeaseEvidence } from "../deploy/treehouse.js";
import { evaluateWorktreeReturn, type CheckoutOwnerObservation, type EligibilityInput, type PoolSlotObservation } from "../worktree-return/eligibility.js";
import { PoolObservationError } from "../worktree-return/preview.js";
import { MAX_STATE_BYTES, readGeneratedPathManifest, readWorktreeBindings, worktreeReturnStateDir, WorktreeReturnStateError, type WorktreeBinding } from "../worktree-return/state.js";
import { fixtureRows, createTreehousePoolFixture, POOL_REPO_KEY, type TreehousePoolFixture } from "./treehouse-pool-fixture.js";

describe("PAP-433 P1 repair: eligibility hardening (disposable Treehouse pool)", () => {
  let pool: TreehousePoolFixture;
  let lease: TreehouseLeaseEvidence;
  let tip: string;
  const branch = "feature/PAP-1-hardening";
  const bindings: WorktreeBinding[] = [];
  const statuses = new Map<string, string>();
  const git = (args: readonly string[], cwd: string) => pool.git(args, cwd);
  const commit = (dir: string, file: string, content: string, message: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), content);
    git(["add", "--", file], dir);
    git(["commit", "-q", "-m", message], dir);
  };
  const observed = () => fixtureRows(pool);
  const evaluate = (extra: Partial<EligibilityInput> = {}, manifest: readonly string[] = ["dist/**"], rows: readonly PoolSlotObservation[] = observed()) => {
    const slot = rows.find(row => row.path === lease.path)!;
    return evaluateWorktreeReturn({ repoKey: POOL_REPO_KEY, repoRoot: pool.repo, targetBranch: "develop", slot, pool: rows, bindings, manifest,
      ticketStatus: ticket => statuses.get(ticket), owners: () => [], processAlive: () => false, gitEnv: pool.env, ...extra });
  };
  /** Same evaluation with the slot (and its binding) moved to another path, as a forged lease row would claim. */
  const evaluateAt = (path: string) => {
    const rows = observed().map(row => row.path === lease.path ? { ...row, path } : row);
    return evaluateWorktreeReturn({ repoKey: POOL_REPO_KEY, repoRoot: pool.repo, targetBranch: "develop", slot: rows.find(row => row.path === path)!, pool: rows,
      bindings: [{ ...bindings[0]!, path }], manifest: ["dist/**"], ticketStatus: ticket => statuses.get(ticket), owners: () => [], processAlive: () => false, gitEnv: pool.env });
  };
  const verdict = (result: { verdict: string; reason: string }) => [result.verdict, result.reason];

  before(() => {
    pool = createTreehousePoolFixture();
    lease = pool.lease("PAP-1");
    git(["checkout", "-q", "-b", branch], lease.path);
    commit(lease.path, ".gitignore", "dist/\n", "ignore dist");
    commit(lease.path, "src/one.txt", "one\n", "one");
    git(["merge", "-q", "--no-ff", "-m", "merge PAP-1", branch], pool.repo);
    tip = git(["rev-parse", "HEAD"], lease.path);
    statuses.set("PAP-1", "done");
    bindings.push({ repoKey: POOL_REPO_KEY, ticket: "PAP-1", leaseId: lease.leaseId, leaseHolder: lease.leaseHolder, path: lease.path, branch });
    mkdirSync(join(lease.path, "dist"));
    writeFileSync(join(lease.path, "dist/bundle.js"), "bundle\n");
  });
  after(() => pool?.cleanup());

  it("control: the authenticated, integrated slot with covered generated data is generated-to-move", () => {
    const result = evaluate();
    assert.deepEqual(verdict(result), ["generated-to-move", "integrated; 1 generated path to move"]);
    assert.deepEqual(result.generated, ["dist/"]);
    assert.equal(result.tip, tip);
  });

  it("R1 a narrow dist/* never authorizes an unexamined private descendant; dist/** covers it fully", () => {
    mkdirSync(join(lease.path, "dist/private"));
    writeFileSync(join(lease.path, "dist/private/key"), "synthetic-private-material\n");
    try {
      const narrow = evaluate({}, ["dist/*"]);
      assert.deepEqual(verdict(narrow), ["needs-review", "unknown ignored path dist/private/key"]);
      assert.deepEqual(narrow.generated, []);
      const full = evaluate({}, ["dist/**"]);
      assert.deepEqual(verdict(full), ["generated-to-move", "integrated; 1 generated path to move"]);
      assert.deepEqual(full.generated, ["dist/"]);
    } finally { rmSync(join(lease.path, "dist/private"), { recursive: true }); }
  });

  it("a leading UTF-8 BOM must not alias an ordinary sibling during inspection", () => {
    const plain = join(lease.path, "dist/sibling");
    const marked = join(lease.path, "dist/\uFEFFsibling");
    writeFileSync(plain, "first");
    writeFileSync(marked, "second");
    try {
      assert.deepEqual(verdict(evaluate()), ["needs-review", "ignored path under dist has a name that cannot be represented exactly"]);
    } finally { rmSync(marked); rmSync(plain); }
  });

  it("R1 a symlink is one entry and is never traversed", () => {
    symlinkSync(join(lease.path, "src"), join(lease.path, "dist/outside"));
    try {
      // Under dist/* the link itself matches; its target's files would not, so a match proves no traversal.
      assert.deepEqual(verdict(evaluate({}, ["dist/*"])), ["generated-to-move", "integrated; 1 generated path to move"]);
    } finally { rmSync(join(lease.path, "dist/outside")); }
  });

  it("R1 FIFOs, names that cannot be decoded exactly and nested repositories fail closed", () => {
    execFileSync("mkfifo", [join(lease.path, "dist/pipe")]);
    try { assert.deepEqual(verdict(evaluate()), ["needs-review", "ignored path dist/pipe is not a regular file, symlink or directory"]); }
    finally { rmSync(join(lease.path, "dist/pipe")); }
    const raw = Buffer.concat([Buffer.from(`${join(lease.path, "dist")}/`), Buffer.from([0x6e, 0xff, 0x6d])]);
    writeFileSync(raw, "x\n");
    try { assert.deepEqual(verdict(evaluate()), ["needs-review", "ignored path under dist has a name that cannot be represented exactly"]); }
    finally { rmSync(raw); }
    mkdirSync(join(lease.path, "dist/vendored/.git"), { recursive: true });
    try { assert.deepEqual(verdict(evaluate()), ["needs-review", "ignored path dist/vendored/.git is a nested Git repository"]); }
    finally { rmSync(join(lease.path, "dist/vendored"), { recursive: true }); }
  });

  it("R3 an alias, a non-root path and a replacement clone with otherwise matching evidence are not authenticated", () => {
    const alias = join(pool.dir, "slot-alias");
    symlinkSync(lease.path, alias);
    assert.deepEqual(verdict(evaluateAt(alias)), ["needs-review", "checkout path is not a physical directory"]);
    assert.deepEqual(verdict(evaluateAt(join(lease.path, "src"))), ["needs-review", "checkout path is not the root of its Git worktree"]);
    const clone = join(pool.dir, "replacement");
    git(["clone", "-q", pool.repo, clone], pool.dir);
    git(["checkout", "-q", "-b", branch, tip], clone);
    assert.equal(git(["rev-parse", "HEAD"], clone), tip);
    assert.deepEqual(verdict(evaluateAt(clone)), ["needs-review", "checkout does not belong to the registered repository"]);
    const sibling = join(pool.dir, "sibling");
    git(["worktree", "add", "-q", "--detach", sibling, tip], pool.repo);
    try {
      renameSync(join(sibling, ".git"), join(sibling, ".git.saved"));
      writeFileSync(join(sibling, ".git"), `gitdir: ${join(pool.repo, ".git/worktrees", "sibling")}\n`);
      writeFileSync(join(pool.repo, ".git/worktrees/sibling/gitdir"), `${join(pool.dir, "elsewhere/.git")}\n`);
      assert.deepEqual(verdict(evaluateAt(sibling)), ["needs-review", "checkout's linked-worktree metadata is missing or inconsistent"]);
    } finally { rmSync(sibling, { recursive: true, force: true }); git(["worktree", "prune"], pool.repo); }
    assert.deepEqual(verdict(evaluate()), ["generated-to-move", "integrated; 1 generated path to move"]);
  });

  it("R2 inherited Git redirects, config parameters and file tracing do not reach Git or the Treehouse observer", () => {
    const traces = ["trace.txt", "trace2.json", "packet.txt"].map(name => join(pool.dir, name));
    const other = join(pool.dir, "other");
    git(["init", "-q", other], pool.dir);
    const hostile: NodeJS.ProcessEnv = { ...pool.env, GIT_TRACE: traces[0]!, GIT_TRACE2_EVENT: traces[1]!, GIT_TRACE_PACKET: traces[2]!,
      GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, "index"), GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='true'",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.untrackedCache", GIT_CONFIG_VALUE_0: "true", TREEHOUSE_DEBUG: "1" };
    const rows = fixtureRows(pool, hostile);
    assert.deepEqual(rows.map(row => [row.path, row.leaseId]), observed().map(row => [row.path, row.leaseId]));
    const result = evaluateWorktreeReturn({ repoKey: POOL_REPO_KEY, repoRoot: pool.repo, targetBranch: "develop", slot: rows.find(row => row.path === lease.path)!, pool: rows,
      bindings, manifest: ["dist/**"], ticketStatus: t => statuses.get(t), owners: () => [], processAlive: () => false, gitEnv: hostile });
    assert.deepEqual(verdict(result), ["generated-to-move", "integrated; 1 generated path to move"]);
    for (const trace of traces) assert.equal(existsSync(trace), false, `${trace} was not written`);
  });

  it("R2 a missing local object is not fetched lazily from a promisor remote; the slot needs review", () => {
    git(["push", "-q", "origin", branch], lease.path);
    const commonDir = join(pool.repo, ".git");
    const object = join(commonDir, "objects", tip.slice(0, 2), tip.slice(2));
    assert.ok(existsSync(object), "tip is a loose object");
    const saved = readFileSync(object);
    for (const [key, value] of [["core.repositoryformatversion", "1"], ["extensions.partialClone", "origin"], ["remote.origin.promisor", "true"]] as const) git(["config", key, value], pool.repo);
    chmodSync(object, 0o644);
    rmSync(object);
    const present = () => spawnSync("git", ["cat-file", "-e", `${tip}^{commit}`], { cwd: pool.repo, env: { ...pool.env, GIT_NO_LAZY_FETCH: "1" } }).status === 0;
    try {
      const result = evaluate();
      assert.equal(result.verdict, "needs-review");
      assert.match(result.reason, /^could not observe /);
      try { observed(); } catch (error) { assert.ok(error instanceof PoolObservationError); }
      assert.equal(present(), false, "no lazy fetch restored the object");
    } finally {
      writeFileSync(object, saved, { mode: 0o444 });
      for (const key of ["extensions.partialClone", "remote.origin.promisor"]) git(["config", "--unset", key], pool.repo);
      git(["config", "core.repositoryformatversion", "0"], pool.repo);
    }
    assert.equal(present(), true);
    assert.equal(evaluate().verdict, "generated-to-move");
  });

  it("R2 a configuration include is refused before Git or Treehouse run under it", () => {
    const rows = observed();
    writeFileSync(join(pool.dir, "included.cfg"), "[core]\n\tfsmonitor = true\n");
    git(["config", "include.path", join(pool.dir, "included.cfg")], pool.repo);
    try {
      assert.deepEqual(verdict(evaluate({}, ["dist/**"], rows)), ["needs-review", "unsupported Git configuration for the repository"]);
      assert.throws(() => observed(), (error: unknown) => error instanceof PoolObservationError && error.problem === "configuration");
    } finally { git(["config", "--unset", "include.path"], pool.repo); }
    const moduleConfig = join(pool.repo, ".git/worktrees", lease.path.split("/").at(-1)!, "modules/mods/beta/config");
    assert.ok(existsSync(moduleConfig), moduleConfig);
    const saved = readFileSync(moduleConfig);
    writeFileSync(moduleConfig, `${saved.toString("utf8")}[includeIf "gitdir:/"]\n\tpath = ${join(pool.dir, "included.cfg")}\n`);
    try {
      assert.deepEqual(verdict(evaluate({}, ["dist/**"], rows)), ["needs-review", "unsupported Git configuration for submodule mods/beta"]);
      assert.throws(() => observed(), (error: unknown) => error instanceof PoolObservationError && error.problem === "configuration");
    } finally { writeFileSync(moduleConfig, saved); }
  });

  it("R4 a pending update of the bound branch or the target branch is a Git lock", () => {
    const refs = join(pool.repo, ".git/refs/heads");
    mkdirSync(join(refs, "feature"), { recursive: true });
    writeFileSync(join(refs, `${branch}.lock`), `${tip}\n`);
    try { assert.deepEqual(verdict(evaluate()), ["needs-review", `Git lock refs/heads/${branch}.lock`]); }
    finally { rmSync(join(refs, `${branch}.lock`)); }
    writeFileSync(join(refs, "develop.lock"), `${tip}\n`);
    try { assert.deepEqual(verdict(evaluate()), ["needs-review", "Git lock refs/heads/develop.lock"]); }
    finally { rmSync(join(refs, "develop.lock")); }
  });

  it("R3 ownership: aliases and subdirectories count, malformed or duplicate rows fail closed, PIDs never prove a running row idle", () => {
    const alias = join(pool.dir, "owner-alias");
    symlinkSync(lease.path, alias);
    const owners = (rows: CheckoutOwnerObservation[]) => evaluate({ owners: () => rows });
    assert.deepEqual(verdict(owners([{ deployId: "d-aaaaaa", status: "running", paths: [alias] }])), ["in-use", "deployment d-aaaaaa is running in the checkout"]);
    assert.deepEqual(verdict(owners([{ deployId: "d-aaaaaa", status: "running", pid: 999_999_999, paths: [join(lease.path, "src")] }])), ["in-use", "deployment d-aaaaaa is running in the checkout"]);
    assert.deepEqual(verdict(owners([{ deployId: "d-aaaaaa", status: "running", pid: -1, paths: [lease.path] }])), ["needs-review", "a deployment registry row is malformed"]);
    assert.deepEqual(verdict(owners([{ deployId: "d-aaaaaa", status: "success", paths: [] }, { deployId: "d-aaaaaa", status: "running", paths: [] }])), ["needs-review", "deployment d-aaaaaa appears more than once in the registry"]);
    assert.deepEqual(verdict(owners([{ deployId: "d-aaaaaa", status: "running", paths: ["relative/path"] }])), ["needs-review", "could not observe deployment d-aaaaaa checkout"]);
    assert.deepEqual(verdict(owners([{ deployId: "d-aaaaaa", status: "\u001b[2Jpaused", paths: [lease.path] }])), ["in-use", "deployment d-aaaaaa is in an unrecognized state in the checkout"]);
    assert.equal(owners([{ deployId: "d-aaaaaa", status: "success", pid: 4242, paths: [alias] }]).verdict, "generated-to-move");
  });

  it("R3 Treehouse attention fields, duplicate paths and unrecognized states keep the slot out of ready", () => {
    const rows = observed();
    const slot = rows.find(row => row.path === lease.path)!;
    const run = (changed: PoolSlotObservation, all: readonly PoolSlotObservation[] = rows.map(row => row.path === lease.path ? changed : row)) =>
      verdict(evaluateWorktreeReturn({ repoKey: POOL_REPO_KEY, repoRoot: pool.repo, targetBranch: "develop", slot: changed, pool: all, bindings, manifest: ["dist/**"],
        ticketStatus: t => statuses.get(t), owners: () => [], processAlive: () => false, gitEnv: pool.env }));
    assert.deepEqual(run({ ...slot, attention: ["locked"] }), ["needs-review", "Treehouse reports locked for the slot"]);
    assert.deepEqual(run({ ...slot, attention: ["owner_pid"] }), ["needs-review", "Treehouse reports owner_pid for the slot"]);
    assert.deepEqual(run(slot, [...rows, { path: lease.path, leased: false, state: "available", processes: 0 }]), ["needs-review", "Treehouse reports this path more than once"]);
    assert.deepEqual(run({ ...slot, state: "le\nased" }), ["needs-review", "Treehouse reports state unknown for a leased slot"]);
  });
});

describe("PAP-433 P1 repair: bounded no-follow worktree-return state reads", () => {
  let dataDir: string;
  let stateDir: string;
  before(() => { dataDir = mkdtempSync(join(tmpdir(), "pa-worktree-state-")); stateDir = worktreeReturnStateDir(dataDir); mkdirSync(stateDir, { recursive: true }); });
  after(() => rmSync(dataDir, { recursive: true, force: true }));
  const bindingsFile = () => join(stateDir, "bindings.jsonl");
  const problem = (run: () => unknown) => {
    try { run(); } catch (error) { assert.ok(error instanceof WorktreeReturnStateError, String(error)); return [error.file, error.problem, error.line]; }
    return "no error";
  };

  it("missing is empty; FIFO, symlink and directory are unsupported files and the FIFO never blocks", () => {
    assert.deepEqual(readWorktreeBindings(dataDir), []);
    assert.deepEqual(readGeneratedPathManifest(POOL_REPO_KEY, dataDir), []);
    execFileSync("mkfifo", [bindingsFile()]);
    try { assert.deepEqual(problem(() => readWorktreeBindings(dataDir)), ["bindings.jsonl", "unsupported-file", undefined]); }
    finally { rmSync(bindingsFile()); }
    writeFileSync(join(dataDir, "target.jsonl"), "");
    symlinkSync(join(dataDir, "target.jsonl"), bindingsFile());
    try { assert.deepEqual(problem(() => readWorktreeBindings(dataDir)), ["bindings.jsonl", "unsupported-file", undefined]); }
    finally { rmSync(bindingsFile()); }
    mkdirSync(join(stateDir, "policy.json"));
    try { assert.deepEqual(problem(() => readGeneratedPathManifest(POOL_REPO_KEY, dataDir)), ["policy.json", "unsupported-file", undefined]); }
    finally { rmSync(join(stateDir, "policy.json"), { recursive: true }); }
  });

  it("oversized, invalid UTF-8, malformed rows and unsafe manifest patterns are typed failures without content", () => {
    writeFileSync(bindingsFile(), Buffer.alloc(MAX_STATE_BYTES + 1, 0x20));
    assert.deepEqual(problem(() => readWorktreeBindings(dataDir)), ["bindings.jsonl", "too-large", undefined]);
    writeFileSync(bindingsFile(), Buffer.from([0x7b, 0xff, 0x7d, 0x0a]));
    assert.deepEqual(problem(() => readWorktreeBindings(dataDir)), ["bindings.jsonl", "malformed", undefined]);
    writeFileSync(bindingsFile(), "\n{\"schema\":\"pa-worktree-binding/v1\",\"token\":\"synthetic-secret-value\"}\n");
    const error = (() => { try { readWorktreeBindings(dataDir); } catch (caught) { return caught as Error; } return undefined; })();
    assert.ok(error instanceof WorktreeReturnStateError && error.line === 2 && !error.message.includes("synthetic-secret-value"));
    rmSync(bindingsFile());
    for (const manifest of [["../outside/**"], ["/abs/**"], ["dist/**x"], [".git/**"], "dist/**"]) {
      writeFileSync(join(stateDir, "policy.json"), JSON.stringify({ repos: { [POOL_REPO_KEY]: { manifest } } }));
      assert.deepEqual(problem(() => readGeneratedPathManifest(POOL_REPO_KEY, dataDir)), ["policy.json", "malformed", undefined], JSON.stringify(manifest));
    }
    writeFileSync(join(stateDir, "policy.json"), "{not json");
    assert.deepEqual(problem(() => readGeneratedPathManifest(POOL_REPO_KEY, dataDir)), ["policy.json", "malformed", undefined]);
    writeFileSync(join(stateDir, "policy.json"), JSON.stringify({ repos: { [POOL_REPO_KEY]: { manifest: ["dist/**"] } } }));
    assert.deepEqual(readGeneratedPathManifest(POOL_REPO_KEY, dataDir), ["dist/**"]);
    rmSync(join(stateDir, "policy.json"));
  });

  it("an unreadable file is distinguished from a missing one", () => {
    assert.notEqual(process.getuid?.(), 0, "this case needs a non-root user: permission bits do not deny root reads");
    writeFileSync(bindingsFile(), "");
    chmodSync(bindingsFile(), 0o000);
    try {
      assert.deepEqual(problem(() => readWorktreeBindings(dataDir)), ["bindings.jsonl", "unreadable", undefined]);
    } finally { chmodSync(bindingsFile(), 0o600); rmSync(bindingsFile()); }
    assert.deepEqual(readWorktreeBindings(dataDir), []);
  });
});
