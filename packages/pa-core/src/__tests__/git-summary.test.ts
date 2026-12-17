import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectGitDisplaySummary, lineTotals, parseStatus, type GitSummaryRepo } from "../context/git-summary.js";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
const lines = (count: number, prefix = "line") => Array.from({ length: count }, (_, i) => `${prefix} ${i}`).join("\n") + "\n";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pap456-git-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "develop");
  writeFileSync(join(repo, "base.txt"), lines(5));
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  return { root, repo, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Three commits only on the feature branch, one only on develop. */
function diverged(repo: string) {
  git(repo, "switch", "-qc", "feature/x");
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(repo, `feature-${i}.txt`), lines(10 + i, `f${i}`));
    git(repo, "add", "."); git(repo, "commit", "-qm", `feature ${i}`);
  }
  git(repo, "switch", "-q", "develop");
  writeFileSync(join(repo, "develop-only.txt"), lines(7));
  git(repo, "add", "."); git(repo, "commit", "-qm", "develop only");
  git(repo, "switch", "-q", "feature/x");
}

const registry = (repo: string, developBranch?: string | null): GitSummaryRepo[] => [{ name: "fixture", path: repo, developBranch }];

test("V3: divergence and committed totals compare the configured local branch", async () => {
  const { repo, cleanup } = fixture();
  try {
    diverged(repo);
    const summary = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.equal(summary.state, "ok");
    assert.equal(summary.branch, "feature/x");
    assert.deepEqual(summary.comparison, { state: "ok", base: "develop", ahead: 3, behind: 1 });
    // Merge-base diff: develop-only changes affect "behind", not deletions.
    assert.deepEqual(summary.committed, { state: "ok", files: 3, additions: 33, deletions: 0 });
    assert.deepEqual(summary.local, { state: "ok", files: 0, additions: 0, deletions: 0, untracked: 0, linesKnown: true });
    // Cross-check against Git directly.
    assert.equal(git(repo, "rev-list", "--left-right", "--count", "HEAD...refs/heads/develop").trim(), "3\t1");
  } finally { cleanup(); }
});

test("V3: a custom base, explicit none, unset and unregistered repositories", async () => {
  const { repo, cleanup } = fixture();
  try {
    diverged(repo);
    git(repo, "branch", "monthly/2026-04", "develop~1");
    const custom = await collectGitDisplaySummary(repo, { repos: registry(repo, "monthly/2026-04"), deadlineMs: 5000 });
    assert.deepEqual(custom.comparison, { state: "ok", base: "monthly/2026-04", ahead: 3, behind: 0 });
    for (const off of [undefined, null, "none", ""]) {
      const summary = await collectGitDisplaySummary(repo, { repos: registry(repo, off), deadlineMs: 5000 });
      assert.deepEqual(summary.comparison, { state: "off" }, String(off));
      assert.equal(summary.committed, undefined);
      assert.equal(summary.branch, "feature/x");
      assert.equal(summary.local?.state, "ok");
    }
    const unregistered = await collectGitDisplaySummary(repo, { repos: [], deadlineMs: 5000 });
    assert.deepEqual(unregistered.comparison, { state: "off" });
    // Two registrations claiming one checkout are ambiguous, not guessed.
    const ambiguous = await collectGitDisplaySummary(repo, { repos: [...registry(repo, "develop"), { name: "dup", path: repo, developBranch: "develop" }], deadlineMs: 5000 });
    assert.deepEqual(ambiguous.comparison, { state: "unknown" });
    assert.deepEqual(ambiguous.committed, { state: "unknown" });
  } finally { cleanup(); }
});

test("V3: a missing configured ref is unknown and recovers when restored; never origin/develop", async () => {
  const { repo, cleanup } = fixture();
  try {
    diverged(repo);
    const tip = git(repo, "rev-parse", "develop").trim();
    git(repo, "update-ref", "refs/remotes/origin/develop", tip);
    git(repo, "branch", "-qD", "develop");
    const missing = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(missing.comparison, { state: "unknown", base: "develop" });
    assert.deepEqual(missing.committed, { state: "unknown" });
    assert.equal(missing.local?.state, "ok");
    git(repo, "branch", "develop", tip);
    const restored = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(restored.comparison, { state: "ok", base: "develop", ahead: 3, behind: 1 });
  } finally { cleanup(); }
});

test("V3: detached, unborn, unrelated histories and outside Git", async () => {
  const { root, repo, cleanup } = fixture();
  try {
    diverged(repo);
    git(repo, "switch", "-q", "--detach", "HEAD~1");
    const detached = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.equal(detached.detached, true);
    assert.equal(detached.branch, undefined);
    assert.deepEqual(detached.comparison, { state: "ok", base: "develop", ahead: 2, behind: 1 });

    git(repo, "switch", "-q", "--orphan", "lonely");
    writeFileSync(join(repo, "only.txt"), "x\n");
    const unborn = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.equal(unborn.unborn, true);
    assert.deepEqual(unborn.comparison, { state: "unknown", base: "develop" });
    assert.deepEqual(unborn.committed, { state: "unknown" });
    git(repo, "add", "."); git(repo, "commit", "-qm", "unrelated root");
    const unrelated = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.equal(unrelated.comparison.state, "ok");
    assert.deepEqual(unrelated.committed, { state: "unknown" }, "no merge base: committed totals withheld, not zero");

    const outside = join(root, "plain");
    mkdirSync(outside);
    const none = await collectGitDisplaySummary(outside, { repos: [], deadlineMs: 5000 });
    assert.equal(none.state, "not-git");
  } finally { cleanup(); }
});

test("V3: a nested path in a linked worktree uses its own HEAD and the primary's configured base", async () => {
  const { root, repo, cleanup } = fixture();
  try {
    diverged(repo);
    git(repo, "switch", "-q", "develop");
    const linked = join(root, "linked");
    git(repo, "worktree", "add", "-q", linked, "feature/x");
    mkdirSync(join(linked, "nested"));
    writeFileSync(join(linked, "feature-0.txt"), lines(12, "f0"));
    const summary = await collectGitDisplaySummary(join(linked, "nested"), { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.equal(summary.branch, "feature/x");
    assert.deepEqual(summary.comparison, { state: "ok", base: "develop", ahead: 3, behind: 1 });
    assert.deepEqual(summary.local, { state: "ok", files: 1, additions: 2, deletions: 0, untracked: 0, linesKnown: true });
    // The primary checkout itself is unaffected.
    const primary = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(primary.comparison, { state: "ok", base: "develop", ahead: 0, behind: 0 });
  } finally { cleanup(); }
});

test("V4/AC4: committed and local scopes stay independent through staging and commit", async () => {
  const { repo, cleanup } = fixture();
  try {
    git(repo, "switch", "-qc", "feature/y");
    for (let i = 0; i < 8; i++) writeFileSync(join(repo, `c${i}.txt`), lines(i === 0 ? 20 : 15));
    writeFileSync(join(repo, "base.txt"), "replaced\n");
    git(repo, "add", "."); git(repo, "commit", "-qm", "eight paths and one edit");
    const before = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(before.committed, { state: "ok", files: 9, additions: 126, deletions: 5 });
    assert.deepEqual(before.local, { state: "ok", files: 0, additions: 0, deletions: 0, untracked: 0, linesKnown: true });

    // Edit three tracked files (+42 -8 net) and add one untracked nested file and an ignored file.
    writeFileSync(join(repo, "c1.txt"), lines(15) + lines(20, "more"));
    writeFileSync(join(repo, "c2.txt"), lines(7));
    writeFileSync(join(repo, "c3.txt"), lines(15) + lines(22, "extra"));
    mkdirSync(join(repo, "new"));
    writeFileSync(join(repo, "new", "untracked.txt"), "u\n");
    writeFileSync(join(repo, ".gitignore"), "ignored.log\n");
    git(repo, "add", ".gitignore"); git(repo, "commit", "-qm", "ignore");
    writeFileSync(join(repo, "ignored.log"), "noise\n");
    const local = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(local.local, { state: "ok", files: 3, additions: 42, deletions: 8, untracked: 1, linesKnown: true });
    assert.deepEqual(local.committed, { state: "ok", files: 10, additions: 127, deletions: 5 });

    // Partial staging alone keeps the totals.
    git(repo, "add", "c1.txt");
    const staged = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(staged.local, local.local);

    // Committing tracked paths only leaves 1u.
    git(repo, "add", "c1.txt", "c2.txt", "c3.txt"); git(repo, "commit", "-qm", "local edits");
    const committed = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(committed.local, { state: "ok", files: 0, additions: 0, deletions: 0, untracked: 1, linesKnown: true });
    assert.equal(committed.committed?.state, "ok");
    git(repo, "add", "."); git(repo, "commit", "-qm", "untracked too");
    const clean = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(clean.local, { state: "ok", files: 0, additions: 0, deletions: 0, untracked: 0, linesKnown: true });
  } finally { cleanup(); }
});

test("V4 setup B: a staged edit reversed only in the working tree is one changed path with zero lines", async () => {
  const { repo, cleanup } = fixture();
  try {
    writeFileSync(join(repo, "base.txt"), lines(9));
    git(repo, "add", "base.txt");
    git(repo, "restore", "--worktree", "--source=HEAD", "base.txt");
    const summary = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(summary.local, { state: "ok", files: 1, additions: 0, deletions: 0, untracked: 0, linesKnown: true });
  } finally { cleanup(); }
});

test("V4: renames count once, binary files add no lines, and reads change nothing", async () => {
  const { repo, cleanup } = fixture();
  try {
    writeFileSync(join(repo, "image.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    git(repo, "add", "."); git(repo, "commit", "-qm", "binary");
    git(repo, "mv", "base.txt", "renamed.txt");
    writeFileSync(join(repo, "image.bin"), Buffer.from([0, 9, 9, 9, 0, 255, 7]));
    const indexBefore = git(repo, "ls-files", "--stage");
    const statusBefore = git(repo, "status", "--porcelain=v2");
    const summary = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), deadlineMs: 5000 });
    assert.deepEqual(summary.local, { state: "ok", files: 2, additions: 0, deletions: 0, untracked: 0, linesKnown: true });
    assert.equal(git(repo, "ls-files", "--stage"), indexBefore);
    assert.equal(git(repo, "status", "--porcelain=v2"), statusBefore);
  } finally { cleanup(); }
});

test("an expired read reports unknown groups, never clean or zero", async () => {
  const { repo, cleanup } = fixture();
  try {
    const slow = (args: string[]) => args[0] === "rev-parse" && args[1] === "--path-format=absolute"
      ? Promise.resolve(`${repo}\n${join(repo, ".git")}\n`) : Promise.reject(new Error("deadline"));
    const summary = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), git: slow, deadlineMs: 5000 });
    assert.equal(summary.state, "unavailable");
    assert.equal(summary.local, undefined);
    assert.deepEqual(summary.comparison, { state: "unknown", base: "develop" });
    const diffFails = async (args: string[], cwd: string) => args[0] === "diff" ? Promise.reject(new Error("deadline")) : git(cwd, ...args);
    const partial = await collectGitDisplaySummary(repo, { repos: registry(repo, "develop"), git: diffFails, deadlineMs: 5000 });
    assert.deepEqual(partial.local, { state: "unknown" });
    assert.deepEqual(partial.committed, { state: "unknown" });
  } finally { cleanup(); }
});

test("parsers handle porcelain v2 and numstat -z records", () => {
  const status = ["# branch.oid " + "a".repeat(40), "# branch.head (detached)", "1 .M N... 100644 100644 100644 x y a.txt",
    "2 R. N... 100644 100644 100644 x y R100 new.txt", "old.txt", "? n/u.txt", "u UU N... 1 2 3 4 a b c conflict.txt", ""].join("\0");
  assert.deepEqual(parseStatus(status), { oid: "a".repeat(40), detached: true, tracked: 3, untracked: 1 });
  assert.deepEqual(lineTotals(["3\t1\ta.txt", "-\t-\tb.bin", "2\t0\t", "old\tname", "new\tname", ""].join("\0")),
    { files: 3, additions: 5, deletions: 1 });
});

test("absent registry evidence and inaccessible paths are unknown, a declared empty map is off", async () => {
  const { root, repo, cleanup } = fixture();
  const previous = process.env;
  process.env = { ...previous, HOME: root, PA_PLATFORM_CONFIG: root, PA_PLATFORM_HOME: root };
  try {
    const read = () => collectGitDisplaySummary(repo, { deadlineMs: 5000 });
    const missing = await read();
    assert.equal(missing.comparison.state, "unknown");
    assert.equal(missing.local?.state, "ok");
    writeFileSync(join(root, "config.yaml"), "repos: {}\n");
    assert.equal((await read()).comparison.state, "off");
    const stale = await collectGitDisplaySummary(repo, { repos: registry(join(root, "missing")), deadlineMs: 5000 });
    assert.equal(stale.comparison.state, "off");
    assert.equal(stale.committed, undefined);
    assert.equal(stale.local?.state, "ok");
    const loop = join(root, "loop");
    symlinkSync(loop, loop);
    const unavailable = await collectGitDisplaySummary(repo, { repos: registry(loop), deadlineMs: 5000 });
    assert.equal(unavailable.comparison.state, "unknown");
    assert.equal(unavailable.local?.state, "ok");
  } finally { process.env = previous; cleanup(); }
});
