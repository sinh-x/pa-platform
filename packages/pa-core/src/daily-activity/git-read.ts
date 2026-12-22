import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { EligibleRepository } from "./admission.js";
import { ActivityBudgetError, type ActivityBudget } from "./budget.js";
import { readWhole, SourceGap } from "./line-reader.js";
import type { CoverageReason } from "./model.js";

/** Read the commits that one repository holds locally. Git runs without a shell,
 * a hook, a helper, a network protocol or the user's settings, and only with
 * commands that write nothing. */

/** Committer time in milliseconds. The first parent is the branch's own line. */
export interface GitCommit { at: number; parents: string[] }
/** `name` has no remote in it, so that a pushed copy shares the name of its branch. */
export interface GitBranch { name: string; tip: string; local: boolean; symbolic: boolean }
export interface GitTag { id: string; name: string; at: number }

export interface GitHistory {
  /** Everything read, by full ID. Only the commits in `local` count. */
  commits: Map<string, GitCommit>;
  /** Reachable from a local branch or the head of a proven worktree. */
  local: Set<string>;
  branches: GitBranch[];
  /** The commit that each proven checkout has now. */
  checkouts: Map<string, string>;
  tags: GitTag[];
  /** Why the history may be incomplete. Empty when all of it was read. */
  gaps: Set<CoverageReason>;
}

export const COMMIT_ID = /^[0-9a-f]{40}$/;
const SAFE = ["--no-pager", "--no-replace-objects", "--no-optional-locks", ...["core.hooksPath=/dev/null", "core.fsmonitor=false", "protocol.allow=never", "advice.graftFileDeprecated=false",
  // Read each commit itself, so that a missing one is noticed.
  "core.commitGraph=false"].flatMap(setting => ["-c", setting])];

/** `whole` is false when Git failed or warned. What it printed until then is still true. */
function git(root: string, budget: ActivityBudget, args: readonly string[], ids?: Iterable<string>): { lines: string[]; whole: boolean } {
  const maxBuffer = budget.remainingBytes();
  if (maxBuffer <= 0) throw new ActivityBudgetError("budget-bytes");
  const run = spawnSync("git", [...SAFE, ...args], {
    cwd: root, input: ids === undefined ? "" : [...ids].map(id => `${id}\n`).join(""), maxBuffer, timeout: Math.ceil(budget.remainingMs()), killSignal: "SIGKILL",
    env: { PATH: process.env["PATH"], LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_GRAFT_FILE: "/dev/null", GIT_CEILING_DIRECTORIES: dirname(root) }, // Never a repository around this one.
  });
  const code = (run.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT" || code === "ENOBUFS") budget.spendBytes((run.stdout?.length ?? 0) + (run.stderr?.length ?? 0));
  if (code === "ETIMEDOUT") throw new ActivityBudgetError("budget-time");
  if (code === "ENOBUFS") throw new ActivityBudgetError("budget-bytes");
  if (!run.stdout) throw new SourceGap("source-unreadable");
  budget.chargeBytes(run.stdout.length + run.stderr.length);
  const lines = run.stdout.toString("utf8").split("\n");
  lines.pop(); // Empty, or a line that was cut off.
  budget.chargeRecords(lines.length);
  return { lines, whole: !run.error && run.status === 0 && run.stderr.length === 0 };
}

/** `heads` are commits that tickets recorded as branch heads. They help to judge
 * a claim on a branch that has changed or gone, and never count by themselves. */
export function readHistory({ root, worktrees }: EligibleRepository, heads: readonly string[], budget: ActivityBudget): GitHistory {
  const gaps = new Set<CoverageReason>();
  const observe = () => {
    const refs = git(root, budget, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)", "refs/heads", "refs/remotes", "refs/tags"]);
    const checkouts = git(root, budget, ["worktree", "list", "--porcelain"]);
    if (!checkouts.lines.length) throw new SourceGap("source-unreadable");
    return { refs: refs.lines, checkouts: checkouts.lines, whole: refs.whole && checkouts.whole };
  };
  const before = observe(), branches: GitBranch[] = [], tagged: string[] = [];
  if (!before.whole || existsSync(join(root, ".git", "shallow"))) gaps.add("history-incomplete");
  for (const line of before.refs) {
    const [tip = "", ref = "", target = ""] = line.split(" "), [, kind, ...rest] = ref.split("/");
    if (!COMMIT_ID.test(tip)) throw new SourceGap("source-unreadable");
    if (kind === "tags") tagged.push(tip);
    else if (kind === "heads" || !target) branches.push({ name: (kind === "heads" ? rest : rest.slice(1)).join("/"), tip, local: kind === "heads", symbolic: target !== "" });
  }
  const proven = new Set([root, ...worktrees]), checkouts = new Map<string, string>(), detached: string[] = [];
  let path = "";
  for (const line of before.checkouts) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (!proven.has(path)) continue;
    // A branch without a commit has a head of zeros.
    else if (/^HEAD (?!0+$)/.test(line)) { const head = line.slice("HEAD ".length); checkouts.set(path, head); detached.push(head); }
  }

  const types = objectTypes(root, [...branches.map(branch => branch.tip), ...detached, ...tagged, ...heads], budget);
  const commitsOf = (ids: readonly string[]) => {
    const found = ids.filter(id => types.get(id) === "commit");
    if (found.length < ids.length) gaps.add("history-incomplete");
    return found;
  };
  const starts = commitsOf([...branches.filter(branch => branch.local).map(branch => branch.tip), ...detached]);
  const tips = [...new Set([...starts, ...commitsOf(branches.map(branch => branch.tip))])];
  const main = walk(root, tips, budget), { commits } = main;
  if (!main.whole) gaps.add("history-incomplete");

  // Heads that no branch reaches any more. A damaged one proves nothing, but it does not spoil the rest.
  const lost = [...new Set(heads)].filter(id => types.get(id) === "commit" && !commits.has(id));
  const extra = walk(root, lost, budget, tips);
  if (extra.whole) for (const [id, commit] of extra.commits) commits.set(id, commit);

  const tags = tagged.some(id => types.get(id) === "tag") ? readTags(root, budget) : { tags: [], whole: true };
  if (!tags.whole || tagged.some(id => !types.has(id))) gaps.add("history-incomplete");
  const after = observe();
  if (JSON.stringify(after) !== JSON.stringify(before)) gaps.add("source-changed");
  return { commits, local: reachable(commits, starts), branches, checkouts, tags: tags.tags, gaps };
}

/** Time and subject of single commits, whether or not a branch reaches them. An ID that is missing or not a commit is left out. */
export function readCommits(root: string, ids: readonly string[], budget: ActivityBudget): Map<string, { at: number; subject: string }> {
  const types = objectTypes(root, ids, budget), wanted = [...new Set(ids)].filter(id => types.get(id) === "commit");
  if (!wanted.length) return new Map();
  const { lines, whole } = git(root, budget, ["rev-list", "--no-walk=unsorted", "--no-commit-header", "--encoding=UTF-8", "--format=%H%x00%ct%x00%s", "--stdin"], wanted);
  if (!whole) throw new SourceGap("history-incomplete");
  return new Map(lines.map(line => { const [id = "", at, subject = ""] = line.split("\0"); return [id, { at: Number(at) * 1000, subject }]; }));
}

/** All commits that the given ones lead to, themselves included. */
export function reachable(commits: GitHistory["commits"], from: readonly string[]): Set<string> {
  const seen = new Set<string>(), open = [...from];
  for (let id = open.pop(); id !== undefined; id = open.pop()) {
    const commit = commits.get(id);
    if (!commit || seen.has(id)) continue;
    seen.add(id);
    open.push(...commit.parents);
  }
  return seen;
}

/** Every commit once. Never stops early at an old date, because a parent can be newer than its child. */
function walk(root: string, tips: readonly string[], budget: ActivityBudget, except: readonly string[] = []): { commits: GitHistory["commits"]; whole: boolean } {
  if (!tips.length) return { commits: new Map(), whole: true };
  const { lines, whole } = git(root, budget, ["rev-list", "--parents", "--timestamp", "--stdin"], [...tips, ...except.map(id => `^${id}`)]);
  return { whole, commits: new Map(lines.map(line => { const [at, id = "", ...parents] = line.split(" "); return [id, { at: Number(at) * 1000, parents }]; })) };
}

/** One entry of the log that Git keeps for a branch or a checkout. The person and the message stay behind. */
interface RefMove { from: string; to: string; at: number; made: boolean; switched: boolean }
/** Newest state and history of a branch or a checkout. Without a readable log, `moves` is empty. */
export interface RefLog { moves: RefMove[]; tip: string | undefined }
const LARGEST_LOG = 4 * 1024 * 1024;
/** What Git writes when it creates a commit in place. A fast-forward, a reset or a finished rebase brings in commits from elsewhere. */
const MADE = /^(?:commit(?: \([a-z-]+\))?: |cherry-pick: |revert: |am: |(?:merge|pull)\b.*: Merge made by )/;

function readMoves(path: string, budget: ActivityBudget): RefMove[] {
  let lines: string[];
  try { lines = Buffer.from(readWhole(path, LARGEST_LOG, budget)).toString("utf8").split("\n"); }
  catch (error) { if (error instanceof ActivityBudgetError) throw error; return []; }
  lines.pop();
  budget.chargeRecords(lines.length);
  const moves = lines.map(line => /^([0-9a-f]{40}) ([0-9a-f]{40}) [^\t]* (\d+) [+-]\d{4}(?:\t(.*))?$/.exec(line));
  if (moves.some(move => !move)) return [];
  return moves.map(move => ({ from: move![1]!, to: move![2]!, at: Number(move![3]) * 1000, made: MADE.test(move![4] ?? ""), switched: (move![4] ?? "").startsWith("checkout: ") }));
}

/** The log of a local branch, whose name Git reported. */
export const branchLog = (root: string, { branches }: GitHistory, name: string, budget: ActivityBudget): RefLog =>
  ({ moves: readMoves(join(root, ".git", "logs", "refs", "heads", name), budget), tip: branches.find(branch => branch.local && branch.name === name)?.tip });

/** The log of a proven checkout. A checkout that was made again has a new log. */
export function checkoutLog(root: string, { checkouts }: GitHistory, path: string, budget: ActivityBudget): RefLog {
  const tip = checkouts.get(path), own = join(root, ".git");
  if (tip === undefined) return { moves: [], tip };
  let folder = own;
  if (path !== root) {
    try { folder = resolve(path, Buffer.from(readWhole(join(path, ".git"), 4096, budget)).toString("utf8").replace(/^gitdir:/, "").trim()); }
    catch (error) { if (error instanceof ActivityBudgetError) throw error; return { moves: [], tip }; }
    if (dirname(folder) !== join(own, "worktrees")) return { moves: [], tip };
  }
  return { moves: readMoves(join(folder, "logs", "HEAD"), budget), tip };
}

/** Whether a log shows a commit. Undefined when the log does not cover its time
 * without a break: Git removes old entries, and a new log starts empty. */
export function shows({ moves, tip }: RefLog, id: string, at: number, counts: (move: RefMove) => boolean): boolean | undefined {
  if (moves.some(move => move.to === id && counts(move))) return true;
  const first = moves[0];
  if (!first || first.at > at) return undefined;
  const whole = moves.every((move, index) => {
    const next = moves[index + 1];
    return next ? move.to === next.from || at < move.at || at > next.at : at < move.at || move.to === tip;
  });
  return whole ? false : undefined;
}

/** The type of each object that is here. A missing object has none, and is never fetched. */
function objectTypes(root: string, ids: readonly string[], budget: ActivityBudget): Map<string, string> {
  if (!ids.length) return new Map();
  const { lines } = git(root, budget, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], new Set(ids));
  return new Map(lines.map(line => line.split(" ") as [string, string]).filter(([, type]) => type !== "missing"));
}

/** Annotated tags. A lightweight tag is only a name, without a time of its own. */
function readTags(root: string, budget: ActivityBudget): { tags: GitTag[]; whole: boolean } {
  const { lines, whole } = git(root, budget, ["for-each-ref", "--format=%(objectname) %(taggerdate:unix) %(refname:lstrip=2)", "refs/tags"]);
  return { whole, tags: lines.flatMap(line => { const [id = "", at, name = ""] = line.split(" "); return at ? [{ id, name, at: Number(at) * 1000 }] : []; }) };
}
