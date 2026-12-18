/*
 * PAP-456 compact Git summary for status displays.
 *
 * Read-only: no fetch, no ref, index or working-tree changes, optional locks
 * disabled, and no external diff drivers or text conversions. Every Git read
 * shares one deadline; a group whose read fails or expires is reported as
 * unknown, never as zero or clean.
 */

import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";

/** One registered repository, as the PA repository registry lists it. */
export interface GitSummaryRepo {
  name: string;
  path: string;
  developBranch?: string | null;
}

export type GitComparison =
  /** No configured base, explicit none, or an unregistered repository. */
  | { state: "off" }
  /** Configured but unreadable: ambiguous ownership, missing ref or failed read. */
  | { state: "unknown"; base?: string }
  | { state: "ok"; base: string; ahead: number; behind: number };

export interface GitLineTotals {
  files: number;
  additions: number;
  deletions: number;
}

export type GitCommittedTotals = ({ state: "ok" } & GitLineTotals) | { state: "unknown" };

export type GitLocalTotals =
  | ({ state: "ok"; untracked: number; /** False when line counts could not be read (for example an unborn HEAD). */ linesKnown: boolean } & GitLineTotals)
  | { state: "unknown" };

export interface GitDisplaySummary {
  /** not-git: the directory is outside any Git working tree. */
  state: "ok" | "not-git" | "unavailable";
  branch?: string;
  detached?: boolean;
  unborn?: boolean;
  head?: string;
  comparison: GitComparison;
  /** Absent when the comparison is off. */
  committed?: GitCommittedTotals;
  local?: GitLocalTotals;
}

export interface GitSummaryOptions {
  /** Registered repositories; loaded from the PA registry when omitted. */
  repos?: readonly GitSummaryRepo[] | (() => readonly GitSummaryRepo[] | Promise<readonly GitSummaryRepo[]>);
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Injected Git runner for tests. */
  git?: GitRunner;
}

export type GitRunner = (args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal) => Promise<string>;

const DEFAULT_DEADLINE_MS = 400;
const MAX_OUTPUT = 4 * 1024 * 1024;
const BASE_OFF = new Set(["", "none"]);
// A conservative subset of valid branch names; anything else is unknown, not guessed.
const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!.*\/$)(?!.*\.lock$)[^\s~^:?*[\\\u0000-\u001f\u007f]{1,200}$/u;

export const runGit: GitRunner = (args, cwd, timeoutMs, signal) => new Promise((resolve, reject) => {
  if (timeoutMs <= 0 || signal?.aborted) { reject(new Error("deadline")); return; }
  execFile("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args], {
    cwd, timeout: timeoutMs, signal, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT, encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  }, (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(stdout));
});

export async function collectGitDisplaySummary(cwd: string, options: GitSummaryOptions = {}): Promise<GitDisplaySummary> {
  const git = options.git ?? runGit;
  const deadline = performance.now() + (options.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const run = (args: string[], at = cwd) => git(args, at, Math.floor(deadline - performance.now()), options.signal);

  let top: string;
  let commonDir: string;
  try {
    const [first, second] = (await run(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])).split("\n");
    if (!first || !second) throw new Error("rev-parse");
    top = first;
    commonDir = second;
  } catch (error) {
    return { state: notGit(error) ? "not-git" : "unavailable", comparison: { state: "unknown" } };
  }

  const statusRead = run(["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignore-submodules=dirty"], top)
    .then(parseStatus);
  const baseRead = configuredBase(top, commonDir, options.repos, run);
  let status: ParsedStatus;
  try { status = await statusRead; } catch {
    const base = await baseRead.catch(() => ({ state: "unknown" as const }));
    return { state: "unavailable", comparison: base.state === "off" ? base : { state: "unknown", ...(base.state === "set" ? { base: base.base } : {}) } };
  }

  const head = status.oid;
  const summary: GitDisplaySummary = {
    state: "ok",
    ...(status.branch ? { branch: status.branch } : {}),
    ...(status.detached ? { detached: true } : {}),
    ...(head ? { head } : { unborn: true }),
    comparison: { state: "unknown" },
  };

  const localRead: Promise<GitLocalTotals> = head
    ? run(["diff", "--numstat", "-z", "--find-renames", "--no-ext-diff", "--no-textconv", head, "--"], top)
      .then(output => ({ state: "ok" as const, ...lineTotals(output), files: status.tracked, untracked: status.untracked, linesKnown: true }))
      .catch(() => ({ state: "unknown" as const }))
    : Promise.resolve({ state: "ok" as const, files: status.tracked, additions: 0, deletions: 0, untracked: status.untracked, linesKnown: status.tracked === 0 });

  const base = await baseRead.catch(() => ({ state: "unknown" as const }));
  if (base.state === "off") {
    summary.comparison = { state: "off" };
  } else if (base.state === "unknown") {
    summary.comparison = { state: "unknown" };
    summary.committed = { state: "unknown" };
  } else {
    summary.comparison = { state: "unknown", base: base.base };
    summary.committed = { state: "unknown" };
    if (head) {
      try {
        const baseSha = (await run(["rev-parse", "--verify", "--quiet", `refs/heads/${base.base}^{commit}`], top)).trim();
        if (!/^[0-9a-f]{40,64}$/.test(baseSha)) throw new Error("base");
        const [counts, committed] = await Promise.allSettled([
          run(["rev-list", "--left-right", "--count", `${head}...${baseSha}`], top),
          run(["diff", "--numstat", "-z", "--find-renames", "--no-ext-diff", "--no-textconv", `${baseSha}...${head}`, "--"], top),
        ]);
        if (counts.status === "fulfilled") {
          const match = /^(\d+)\s+(\d+)\s*$/.exec(counts.value);
          if (match) summary.comparison = { state: "ok", base: base.base, ahead: Number(match[1]), behind: Number(match[2]) };
        }
        if (committed.status === "fulfilled" && summary.comparison.state === "ok") {
          summary.committed = { state: "ok", ...lineTotals(committed.value) };
        }
      } catch { /* missing configured ref or expired read: stays unknown */ }
    }
  }
  summary.local = await localRead;
  return summary;
}

function notGit(error: unknown): boolean {
  const stderr = (error as { stderr?: unknown })?.stderr;
  return typeof stderr === "string" && /not a git repository/i.test(stderr);
}

interface ParsedStatus {
  oid?: string;
  branch?: string;
  detached: boolean;
  tracked: number;
  untracked: number;
}

/** Parse `git status --porcelain=v2 -z --branch`. A renamed path counts once. */
export function parseStatus(output: string): ParsedStatus {
  const fields = output.split("\0");
  const result: ParsedStatus = { detached: false, tracked: 0, untracked: 0 };
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    if (!field) continue;
    if (field.startsWith("# branch.oid ")) {
      const oid = field.slice(13).trim();
      if (/^[0-9a-f]{40,64}$/.test(oid)) result.oid = oid;
    } else if (field.startsWith("# branch.head ")) {
      const head = field.slice(14);
      if (head === "(detached)") result.detached = true;
      else result.branch = head;
    } else if (field.startsWith("1 ") || field.startsWith("u ")) {
      result.tracked++;
    } else if (field.startsWith("2 ")) {
      result.tracked++;
      index++; // the original path of a rename or copy
    } else if (field.startsWith("? ")) {
      result.untracked++;
    }
  }
  return result;
}

/** Sum `git diff --numstat -z` output. Binary files count as files without lines. */
export function lineTotals(output: string): GitLineTotals {
  const fields = output.split("\0");
  const totals: GitLineTotals = { files: 0, additions: 0, deletions: 0 };
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(field);
    if (!match) continue;
    totals.files++;
    if (match[1] !== "-") totals.additions += Number(match[1]);
    if (match[2] !== "-") totals.deletions += Number(match[2]);
    // With -z a rename leaves the path empty and supplies the old and new paths next.
    if (match[3] === "") index += 2;
  }
  return totals;
}

type BaseSelection = { state: "off" } | { state: "unknown" } | { state: "set"; base: string };

/**
 * Map the checkout to exactly one registered primary repository by its common
 * Git directory and read only that repository's configured developBranch. No
 * basename, upstream, remote default or implicit develop.
 */
async function configuredBase(
  top: string, commonDir: string, source: GitSummaryOptions["repos"],
  run: (args: string[], at?: string) => Promise<string>,
): Promise<BaseSelection> {
  let repos: readonly GitSummaryRepo[];
  try {
    repos = typeof source === "function" ? await source() : source ?? await registeredRepos();
  } catch { return { state: "unknown" }; }
  let common: string;
  try { common = realpathSync(commonDir); } catch { return { state: "unknown" }; }
  let unresolved = false;
  const matches = repos.filter(repo => {
    try {
      const dotGit = join(repo.path, ".git");
      return statSync(dotGit).isDirectory() && realpathSync(dotGit) === common;
    } catch (error) {
      // A stale path has no common directory to match. Permission and other
      // lookup failures leave the registration genuinely unresolved.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unresolved = true;
      return false;
    }
  });
  if (matches.length === 0) return unresolved ? { state: "unknown" } : { state: "off" };
  if (matches.length > 1) return { state: "unknown" };
  const repo = matches[0]!;
  let primary: string;
  try { primary = realpathSync(repo.path); } catch { return { state: "unknown" }; }
  if (realpathSync(top) !== primary) {
    // A linked worktree inherits the primary's base only when Git lists it.
    try {
      const listed = (await run(["worktree", "list", "--porcelain", "-z"], primary)).split("\0")
        .filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
      const resolved = listed.map(path => { try { return realpathSync(path); } catch { return path; } });
      if (!resolved.includes(realpathSync(top))) return { state: "unknown" };
    } catch { return { state: "unknown" }; }
  }
  const configured = repo.developBranch;
  if (configured === undefined || configured === null) return { state: "off" };
  if (typeof configured !== "string") return { state: "unknown" };
  if (BASE_OFF.has(configured.trim().toLowerCase())) return { state: "off" };
  return BRANCH_NAME.test(configured) ? { state: "set", base: configured } : { state: "unknown" };
}

async function registeredRepos(): Promise<GitSummaryRepo[]> {
  const { loadReposYaml } = await import("../repos.js");
  return Object.entries(loadReposYaml(undefined, true)).map(([name, { path, developBranch }]) => ({ name, path, developBranch }));
}
