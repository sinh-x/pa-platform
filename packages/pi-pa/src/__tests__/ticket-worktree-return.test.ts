import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, emitCompletedEvent, emitPidEvent, emitStartedEvent, getTicketsDir, TicketStore, withWorktreeReleaseRegistryFence, type TicketWorktreeSelectionEvidence } from "@pa-platform/pa-core";
import { TreehouseClient } from "../treehouse.js";
import { prepareTicketWorktreeReturn } from "../ticket-worktree-return.js";

const deploymentId = "d-363aaa";
const binary = process.env.PA_TREEHOUSE_BINARY;
const branch = "feature/PAP-363-fixture";
const ticket = "PAP-363";
const holder = "pa:fixture:PAP-363";
function fixture(realBinary?: string, unmerged = false) {
  const old = { ...process.env }, root = mkdtempSync(join(tmpdir(), "pap363-return-"));
  for (const key of Object.keys(process.env)) if (/^(PA_|PI_|GIT_|TREEHOUSE_)/.test(key) && key !== "PA_SQLITE_NATIVE_BINDING") delete process.env[key];
  for (const [key, path] of Object.entries({ PA_AI_USAGE_HOME: "usage", PA_PLATFORM_CONFIG: "config", PA_REGISTRY_DB: "registry.db", TREEHOUSE_ROOT: "pool", HOME: "home", XDG_CONFIG_HOME: "xdg" })) process.env[key] = join(root, path);
  const repo = join(root, "repo"), config = process.env.PA_PLATFORM_CONFIG!;
  for (const path of [repo, config, getTicketsDir(), process.env.HOME!, process.env.XDG_CONFIG_HOME!]) mkdirSync(path, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(repo, "init", "-b", "develop"); git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, "tracked"), "baseline\n"); writeFileSync(join(repo, ".gitignore"), "ignored\n");
  git(repo, "add", "."); git(repo, "commit", "-m", "baseline");
  const head = git(repo, "rev-parse", "HEAD");
  const real = (...args: string[]) => execFileSync(realBinary!, args, { cwd: repo, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  const allocated = realBinary ? JSON.parse(real("get", "--no-fetch", "--lease", "--lease-holder", holder, "--json")) as { path: string; lease_id: string } : undefined;
  const worktree = allocated?.path ?? join(root, "checkout");
  if (allocated) git(worktree, "switch", "-c", branch);
  else git(repo, "worktree", "add", "-b", branch, worktree);
  if (unmerged) git(worktree, "commit", "--allow-empty", "-m", "not integrated");
  const s: TicketWorktreeSelectionEvidence = { repoKey: "fixture", repoRoot: repo, ticket, worktreeRoot: worktree, branch, baseSha: head, headSha: git(worktree, "rev-parse", "HEAD"),
    gitDir: git(worktree, "rev-parse", "--absolute-git-dir"), gitCommonDir: git(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    leaseId: allocated?.lease_id ?? "fixture-lease", leaseHolder: holder };
  writeFileSync(join(config, "config.yaml"), `repos:\n  fixture:\n    path: ${repo}\n    prefix: PAP\n`);
  const ticketPath = join(getTicketsDir(), `${ticket}.json`);
  const writeLink = (next = s.headSha) => writeFileSync(ticketPath, JSON.stringify({ id: ticket, project: "fixture", status: "pending-implementation",
    linkedBranches: [{ repo: "fixture", state: "materialized", baseSha: head, headSha: next, sha: next, branch }] }));
  writeLink();
  const start = (id: string) => emitStartedEvent({ deploymentId: id, team: "rogue-one", mode: "rogue-one", repo: worktree, repoRoot: repo, worktreeRoot: worktree,
    ticketId: ticket, binary: "ppa", runtime: "pi", invocationChannel: "cli", ticketWorktreeSelection: JSON.stringify(s) });
  start(deploymentId);
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid);
  emitPidEvent({ deploymentId, team: "rogue-one", pid });
  emitCompletedEvent({ deploymentId, team: "rogue-one", status: "partial", exitCode: 0 });
  let leased = true, observedId = s.leaseId, result: "success" | "lost" | "contradiction" = "success";
  const calls: string[][] = [];
  const fake = new TreehouseClient({ run: args => {
    calls.push([...args]);
    const output = (value: string, status: number | null = 0) => ({ stdout: Buffer.from(value), stderr: Buffer.alloc(0), status });
    if (args[0] === "--version") return output("v3.1.8\n");
    if (args[0] === "return") {
      assert.equal(new TicketStore().get(ticket)?.comments.length, 1, "durable consent before Treehouse effect");
      assert.deepEqual(args, ["return", `--if-lease-id=${s.leaseId}`, `--if-lease-holder=${holder}`, "--", worktree]);
      if (result !== "contradiction") leased = false;
      return output("", result === "lost" ? null : 0);
    }
    assert.deepEqual(args, ["status", "--json"]);
    return output(JSON.stringify([leased ? { status: "leased", path: worktree, lease_id: observedId, lease_holder: holder, processes: [] }
      : { status: "available", path: worktree, processes: [] }]));
  } });
  return { repo, worktree, git, read: () => readFileSync(ticketPath, "utf8"), s, writeLink, start, result: (value: typeof result) => { result = value; }, replace: () => { observedId = "replacement"; },
    real, calls, owner: (selection = s) => prepareTicketWorktreeReturn(deploymentId, selection, realBinary ? new TreehouseClient({ binary: realBinary }) : fake),
    close() { closeDb(); process.env = old; rmSync(root, { recursive: true, force: true }); } };
}

test("a pending same-checkout PPA start after preview blocks before consent or Treehouse return", () => {
  const f = fixture();
  try {
    const owner = f.owner(); assert.equal(owner.inspect(), undefined);
    f.start("d-363bbb"); // No PID yet: still inside a real admission window.
    assert.deepEqual(owner.returnAfterConsent(), { outcome: "retained", reason: "busy" });
    assert.equal(f.calls.filter(([op]) => op === "return").length, 0);
    assert.equal(new TicketStore().get(ticket)?.comments.length, 0);
  } finally { f.close(); }
});

test("a second registry writer cannot register a start inside the release fence", () => {
  const f = fixture();
  try {
    const child = `import { getDb, emitStartedEvent } from '@pa-platform/pa-core';
      try { getDb(); emitStartedEvent(${JSON.stringify({ deploymentId: "d-363bbb", team: "rogue-one", repo: f.worktree, worktreeRoot: f.worktree, runtime: "pi" })}); }
      catch (error) { if (error.code === 'SQLITE_BUSY') process.exit(23); throw error; }`;
    const attempt = () => spawnSync(process.execPath, ["--input-type=module", "-e", child], { encoding: "utf8", timeout: 10_000 });
    withWorktreeReleaseRegistryFence(deploymentId, f.s, () => {
      const result = attempt(); assert.equal(result.status, 23, result.stderr);
    });
    const result = attempt(); assert.equal(result.status, 0, result.stderr);
    assert.equal(f.owner().inspect(), "busy");
  } finally { f.close(); }
});

test("a clean unintegrated commit is kept even with explicit consent", () => {
  const f = fixture(undefined, true);
  try {
    assert.equal(f.owner().inspect(), "unmerged");
    assert.deepEqual(f.owner().returnAfterConsent(), { outcome: "retained", reason: "unmerged" });
    assert.equal(f.calls.filter(([op]) => op === "return").length, 0);
  } finally { f.close(); }
});

test("ignored, staged, untracked, and replacement-lease changes stop before approval and effect", () => {
  const f = fixture();
  try {
    for (const file of ["ignored", "scratch", "tracked"]) {
      writeFileSync(join(f.worktree, file), "new\n");
      if (file === "tracked") f.git(f.worktree, "add", "tracked");
      assert.equal(f.owner().inspect(), "dirty");
      assert.deepEqual(f.owner().returnAfterConsent(), { outcome: "retained", reason: "dirty" });
      if (file === "tracked") f.git(f.worktree, "restore", "--staged", "--worktree", "tracked"); else rmSync(join(f.worktree, file));
    }
    const owner = f.owner(); assert.equal(owner.inspect(), undefined);
    f.replace();
    assert.deepEqual(owner.returnAfterConsent(), { outcome: "retained", reason: "changed" });
    assert.equal(f.calls.filter(([op]) => op === "return").length, 0);
    assert.equal(new TicketStore().get(ticket)?.comments.length, 0);
  } finally { f.close(); }
});

for (const response of ["success", "lost", "contradiction"] as const) test(`one conditional return, durable consent and independent readback: ${response}`, () => {
  const f = fixture();
  try {
    const owner = f.owner(); assert.equal(owner.inspect(), undefined);
    f.result(response);
    const first = owner.returnAfterConsent();
    assert.equal(first.outcome, response === "success" ? "released" : "unknown");
    assert.deepEqual(owner.returnAfterConsent(), { outcome: "retained", reason: "prior-attempt" });
    if (response === "contradiction") assert.deepEqual(f.owner().returnAfterConsent(), { outcome: "retained", reason: "prior-attempt" });
    assert.equal(f.calls.filter(([op]) => op === "return").length, 1);
    assert.equal(new TicketStore().get(ticket)?.comments.length, 1);
  } finally { f.close(); }
});

test("packaged Treehouse returns exactly the approved integrated disposable slot and makes it reusable", { skip: !binary }, () => {
  const f = fixture(binary);
  try {
    const owner = f.owner(); assert.equal(owner.inspect(), undefined);
    const result = owner.returnAfterConsent();
    assert.equal(result.outcome, "released", JSON.stringify(result));
    assert.equal(f.git(f.repo, "rev-parse", `refs/heads/${branch}`), f.s.headSha);
    assert.equal(readFileSync(join(f.worktree, "tracked"), "utf8"), "baseline\n");
    const reacquired = JSON.parse(f.real("get", "--no-fetch", "--lease", "--lease-holder", "pa:fixture:PAP-364", "--json"));
    assert.equal(reacquired.path, f.worktree);
    assert.notEqual(reacquired.lease_id, f.s.leaseId);
  } finally { f.close(); }
});
