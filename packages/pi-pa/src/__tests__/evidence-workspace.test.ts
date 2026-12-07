import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { observeAbsoluteWorkspaceDirectories, observeWorkspaceConfig } from "@pa-platform/pa-core";
import { verifyEvidenceWorkspace, checkEvidenceWorkspace } from "../evidence-workspace.js";
import { workspaceFixture } from "./evidence-workspace-fixture.js";

const refusal = (reason: string) => ({ status: "refused", reason });

test("committed projection verifies independently from both canonical and leased checkouts", t => {
  const f = workspaceFixture(t);
  const a = f.linked("alpha", "ALP-1"), b = f.linked("beta", "BET-1");
  for (const [key, linked, ticket] of [["alpha", a, "ALP-1"], ["beta", b, "BET-1"]] as const) f.withEnv(() => {
    const normal = verifyEvidenceWorkspace({ cwd: f.roots[key] });
    assert.equal(normal.status === "verified" && normal.path, f.shared);
    const before = readFileSync(linked.ticketPath);
    let calls = 0;
    const verified = verifyEvidenceWorkspace({ cwd: linked.worktree, ticket }, { treehouse: {
      selectExisting: (root, repo, id) => { calls++; assert.deepEqual([root, repo, id], [f.roots[key], key, ticket]); return linked.lease; },
    } });
    assert.equal(calls, 2);
    assert.equal(verified.status === "verified" && verified.path, f.shared);
    assert.deepEqual(readFileSync(linked.ticketPath), before);
    assert.equal(f.git(linked.worktree, "status", "--porcelain"), "");
    assert.deepEqual(checkEvidenceWorkspace({ cwd: f.roots[key] }), { status: "verified" });
  });
  f.withEnv(() => {
    const result = verifyEvidenceWorkspace({ cwd: f.roots.gamma });
    assert.equal(result.status === "verified" && result.path, f.distinct);
    assert.deepEqual(checkEvidenceWorkspace({ cwd: f.roots.delta }), { status: "unassigned" });
    assert.deepEqual(checkEvidenceWorkspace({ cwd: f.dir }), refusal("checkout"));
  });
});

test("committed absolute definitions verify without a locator root and refuse unsafe destinations", t => {
  const f = workspaceFixture(t, "absolute");
  const config = f.withEnv(observeWorkspaceConfig);
  assert.equal(config.root, undefined);
  assert.deepEqual([...config.absoluteWorkspaces], [["shared", f.shared], ["distinct", f.distinct]]);
  const observe = (paths = config.absoluteWorkspaces, excluded = Object.values(f.roots)) => observeAbsoluteWorkspaceDirectories(paths, excluded);
  assert.equal(observe().found.get("shared")?.path, f.shared);
  assert.equal(observe().stamp, observe().stamp);
  const reject = (path: string, reason: string) => assert.throws(() => observe(new Map([["test", path]])), { message: reason });
  chmodSync(f.shared, 0o750);
  reject(f.shared, "destination");
  chmodSync(f.shared, 0o700);
  symlinkSync(f.shared, join(f.root, "alias"));
  reject(join(f.root, "alias"), "destination");
  reject(join(f.root, "missing"), "destination");
  const nested = join(f.shared, "nested");
  mkdirSync(nested, { mode: 0o700 });
  for (const path of [f.shared, nested]) {
    assert.throws(() => observe(new Map([["shared", f.shared], ["duplicate", path]])), { message: "overlap" });
  }
  reject(f.roots.alpha, "overlap");
  reject(f.dir, "overlap");
  assert.throws(() => observe(config.absoluteWorkspaces, [join(f.root, "alias", "future")]), { message: "overlap" });
  assert.throws(() => observeAbsoluteWorkspaceDirectories(config.absoluteWorkspaces, [], {
    root: f.root, definitions: new Map([["legacy", "private-canary"]]),
  }), { message: "overlap" });
  writeFileSync(join(f.central, "config.yaml"), f.tracked + "# changed working bytes\n");
  assert.throws(() => f.withEnv(observeWorkspaceConfig), { message: "configuration" });
});

test("wrong identity, stale HEAD, returned or reissued lease cannot produce a path", t => {
  const f = workspaceFixture(t);
  const a = f.linked("alpha", "ALP-1"), b = f.linked("beta", "BET-1");
  const select = (ticket: string | undefined, selectExisting = () => a.lease) => f.withEnv(() =>
    verifyEvidenceWorkspace({ cwd: a.worktree, ...(ticket ? { ticket } : {}) }, { treehouse: { selectExisting } }));
  assert.deepEqual(select(undefined), refusal("ticket-worktree"));
  assert.deepEqual(select("BET-1"), refusal("ticket-worktree"));
  assert.deepEqual(select("ALP-1", () => b.lease), refusal("ticket-worktree"));
  assert.deepEqual(select("ALP-1", () => { throw new Error(f.shared); }), refusal("ticket-worktree"));
  let calls = 0;
  assert.deepEqual(select("ALP-1", () => (++calls === 1 ? a.lease : { ...a.lease, leaseId: "reissued" })), refusal("changed"));
  f.git(a.worktree, "commit", "--allow-empty", "-m", "moved HEAD");
  assert.deepEqual(select("ALP-1"), refusal("ticket-worktree"));
  f.git(f.roots.alpha, "worktree", "remove", a.worktree);
  assert.deepEqual(select("ALP-1"), refusal("checkout"));
});

test("legacy marker presence or uncertainty blocks only opted-in lookup; never opens marker", t => {
  const f = workspaceFixture(t);
  const a = f.linked("alpha", "ALP-1");
  f.withEnv(() => {
    const check = () => verifyEvidenceWorkspace({ cwd: a.worktree, ticket: "ALP-1" }, { treehouse: { selectExisting: () => a.lease } });
    for (const repo of [f.roots.alpha, a.worktree]) {
      const parent = join(repo, ".local"), marker = join(parent, "project-workspace.json");
      mkdirSync(parent, { mode: 0o700 });
      symlinkSync("absent", marker);
      assert.deepEqual(check(), refusal("legacy"));
      unlinkSync(marker);
      writeFileSync(marker, "not even JSON", { mode: 0o000 });
      assert.deepEqual(check(), refusal("legacy"));
      unlinkSync(marker);
      chmodSync(parent, 0o600);
      assert.deepEqual(check(), refusal("legacy-unknown"));
      chmodSync(parent, 0o700);
      assert.equal(check().status, "verified");
    }
  });
});

test("destination failures are bounded and do not create, follow aliases or use untracked config", t => {
  const f = workspaceFixture(t);
  f.withEnv(() => {
    const request = { cwd: f.roots.alpha };
    const check = () => checkEvidenceWorkspace(request);
    const synthetic = (root: string, defs: [string, string][]) => verifyEvidenceWorkspace(request, {
      config: () => ({ ...observeWorkspaceConfig(), root, workspaces: new Map(defs) }),
    });
    chmodSync(f.shared, 0o755);
    assert.deepEqual(check(), refusal("destination"));
    chmodSync(f.shared, 0o700);
    mkdirSync(join(f.shared, "nested"), { mode: 0o700 });
    symlinkSync(f.shared, join(f.root, "alias"));
    for (const locator of ["alias", "missing"]) assert.deepEqual(synthetic(f.root, [["shared", locator]]), refusal("destination"));
    for (const locator of ["private-canary", "private-canary/nested"]) {
      assert.deepEqual(synthetic(f.root, [["shared", "private-canary"], ["distinct", locator]]), refusal("overlap"));
    }
    assert.deepEqual(synthetic(f.dir, [["shared", "alpha"]]), refusal("overlap"));
    assert.deepEqual(synthetic(f.dir, [["shared", "alpha/.git"]]), refusal("overlap"));
    assert.deepEqual(synthetic(f.ai, [["shared", "deployments"]]), refusal("overlap"));
    writeFileSync(join(f.central, "config.yaml"), f.tracked.replace("locator: private-canary", "locator: another"));
    assert.deepEqual(check(), refusal("configuration"));
  });
});
