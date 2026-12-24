import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { requireProof } from "./task-history.js";
import { fileDigest, same, type Assignment } from "./agy-assignment.js";

// The fixture owner supplies an isolated repository, environment and a
// fixed check runner. Never execute a command string from the brief.
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
    cwd, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\n$/, "");
}

export function target(a: Assignment) {
  const cwd = a.checkout;
  same(realpathSync(cwd), cwd);
  same(git(cwd, "rev-parse", "--show-toplevel"), cwd);
  same(git(a.primary, "rev-parse", "--show-toplevel"), a.primary);
  same(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"), join(a.primary, ".git"));
  same(git(cwd, "symbolic-ref", "--short", "HEAD"), a.branch);
  const stat = statSync(cwd, { bigint: true });
  return stat.dev + ":" + stat.ino;
}

export function startTarget(a: Assignment) {
  const key = target(a);
  same(git(a.checkout, "rev-parse", "HEAD"), a.start);
  same(git(a.checkout, "status", "--porcelain", "--untracked-files=all", "--ignored"), "");
  return key;
}

function candidate(a: Assignment, key: string) {
  same(target(a), key);
  same(fileDigest(a.brief), a.digest);
  const read = (...args: string[]) => git(a.checkout, ...args);
  const commit = read("rev-parse", "HEAD");
  same(read("rev-list", "--parents", "-1", commit), commit + " " + a.start);
  const paths = read("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", a.start, commit).split("\0").slice(0, -1);
  requireProof(paths.length && paths.every(path => a.paths.includes(path)));
  // An index flag must not hide a different working copy from checks.
  requireProof(read("ls-files", "-v", "-z").split("\0").every(row => !row || row.startsWith("H ")));
  same(read("status", "--porcelain", "-z", "--untracked-files=no"), "");
  const extras = read("ls-files", "--others", "-z").split("\0").slice(0, -1);
  same(extras.sort(), [...a.generated].sort());
  const generated = extras.map(path => [path, fileDigest(join(a.checkout, path))]);
  return { commit, tree: read("rev-parse", "HEAD^{tree}"), paths, generated };
}

export interface Link {
  intent: string;
  child: string;
  job: string;
  key: string;
  attempt: number;
  digest: string;
}

export function observeChecks(a: Assignment, link: Link, run: (check: string, cwd: string) => number) {
  const inputs = candidate(a, link.key);
  const checks = a.checks.map(check => {
    const exit = run(check, a.checkout);
    same(candidate(a, link.key), inputs);
    return { check, exit };
  });
  return { link, inputs, checks };
}

export interface PhaseEvidence {
  tested: ReturnType<typeof observeChecks>;
  change: { link: Link; commit: string; objective: string };
  report: { link: Link; commit: string; producer: string; root: string; path: string; digest: string };
}

// The assignment owner supplies the attributable change, authenticated
// check observations and frozen artifact reference independently of Git.
export function verifyPhase(a: Assignment, link: Link, proof: PhaseEvidence) {
  const inputs = candidate(a, link.key);
  const { commit } = inputs;
  same(proof.tested, { link, inputs, checks: a.checks.map(check => ({ check, exit: 0 })) });
  const phase = a.declaration.effects.find(e => e.id === a.obligation)!;
  same(proof.change, { link, commit, objective: phase.expected });
  const report = proof.report;
  same(report.link, link);
  requireProof(report.producer === link.child && report.commit === commit &&
    report.path === "reports/builder-session.html" && fileDigest(join(report.root, report.path)) === report.digest);
  return commit;
}
