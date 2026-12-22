import { sweepFull } from "../worktree-return/triggers.js";
import type { WorktreeBinding } from "../worktree-return/state.js";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { formatBoundedFiveFieldDiagnostic, loadReposYaml } from "../repos.js";
import { TicketStore } from "../tickets/store.js";
import { deriveTreehouseLeaseHolder, TreehouseClient, type TreehouseLeaseEvidence } from "./treehouse.js";

// Match the holder grammar used by the managed Builder without invoking its admission.
export { CANONICAL_TICKET_ID_PATTERN as trackedWorktreeTicket } from "../tickets/validate.js";
const unsafeText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

type Failure = "sweep" | "repository" | "key" | "treehouse" | "full" | "duplicates" | "checkout" | "allocation";
class WorktreeSelectionError extends Error {
  constructor(readonly kind: Failure, readonly mayHaveLeased = false, readonly fullRepo?: {repoKey: string; repoRoot: string}) { super(kind); }
}

export type TrackedWorktree =
  | { kind: "would-acquire"; repoRoot: string }
  | { kind: "reused" | "acquired"; repoRoot: string; cwd: string; branch: string; warning?: string };

export interface TrackedWorktreeDependencies {
  treehouse?: Pick<TreehouseClient, "inspectAvailability" | "getLease">;
  git?: (args: string[], cwd: string) => string;
  loadRepos?: typeof loadReposYaml;
  ticket?: (id: string) => ReturnType<TicketStore["get"]>;
}

function physical(path: string): string {
  if (!path || path.length > 4096 || unsafeText.test(path) || !isAbsolute(path) || realpathSync(path) !== path) throw new Error("invalid path");
  return path;
}

function checkout(git: NonNullable<TrackedWorktreeDependencies["git"]>, cwd: string): { root: string; commonDir: string } {
  const paths = git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], cwd).split("\n");
  if (paths.length !== 3 || paths[2] !== "") throw new Error("unverified checkout");
  return { root: physical(paths[0]!), commonDir: physical(paths[1]!) };
}

function registeredRoots(git: NonNullable<TrackedWorktreeDependencies["git"]>, cwd: string): string[] {
  return git(["worktree", "list", "--porcelain", "-z"], cwd).split("\0").filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
}

function findPrimary(git: NonNullable<TrackedWorktreeDependencies["git"]>, cwd: string): { repoRoot: string; commonDir: string } {
  try {
    const current = checkout(git, cwd);
    const roots = registeredRoots(git, current.root);
    const repoRoot = physical(roots[0]!);
    const primary = checkout(git, repoRoot);
    if (primary.root !== repoRoot || primary.commonDir !== current.commonDir || !roots.includes(current.root)) throw new Error("repository mismatch");
    return { repoRoot, commonDir: current.commonDir };
  } catch { throw new WorktreeSelectionError("repository"); }
}

function findRepoKey(repoRoot: string, loadRepos: typeof loadReposYaml): string {
  try {
    const matches = Object.entries(loadRepos()).filter(([, repo]) => {
      if (!isAbsolute(repo.path)) return false;
      try { return realpathSync(repo.path) === repoRoot; } catch { return false; }
    });
    if (matches.length > 1) throw new Error("ambiguous repository key");
    return matches[0]?.[0] ?? (basename(repoRoot).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 128) || "repo");
  } catch { throw new WorktreeSelectionError("key"); }
}

const noGitOverrides = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
function gitRunner(env: NodeJS.ProcessEnv): NonNullable<TrackedWorktreeDependencies["git"]> {
  return (args, cwd) => execFileSync("git", ["--no-pager", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd, env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024,
  });
}

function currentBranch(git: NonNullable<TrackedWorktreeDependencies["git"]>, cwd: string): string {
  try {
    const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd).trimEnd();
    return branch && !unsafeText.test(branch) && branch.length <= 256 ? branch : "unknown";
  } catch (error) { return (error as { status?: number }).status === 1 ? "detached HEAD" : "unknown"; }
}

function selectBranch(git: NonNullable<TrackedWorktreeDependencies["git"]>, cwd: string, before: string, linked: string): { branch: string; warning?: string } {
  if (before === linked) return { branch: before };
  try {
    if (linked.startsWith("-") || linked.length > 256 || unsafeText.test(linked)) throw new Error("invalid branch");
    git(["check-ref-format", `refs/heads/${linked}`], cwd);
  } catch { return { branch: before, warning: "The linked branch name could not be verified; the checkout was not switched." }; }
  try {
    if (git(["status", "--porcelain=v1", "-z", "--untracked-files=normal"], cwd) !== "") {
      return { branch: before, warning: "The worktree has local changes; the checkout was not switched." };
    }
  } catch { return { branch: before, warning: "The worktree could not be checked for local changes; the checkout was not switched." }; }
  try { git(["switch", "--no-guess", "--no-overwrite-ignore", "--", linked], cwd); }
  catch { return { branch: currentBranch(git, cwd), warning: "Git would not switch to the linked branch; PA did not force a switch." }; }
  const branch = currentBranch(git, cwd);
  return branch === linked ? { branch } : { branch, warning: "The linked branch could not be confirmed after the switch." };
}

/** Explicit checkout routing only. No PA custody, managed admission or ticket updates. */
export function resolveTrackedWorktree(input: { cwd: string; ticket: string; dryRun: boolean; env: NodeJS.ProcessEnv; onLease?: (lease: WorktreeBinding) => void; beforeSwitch?: (cwd: string) => void }, deps: TrackedWorktreeDependencies = {}): TrackedWorktree {
  const env = noGitOverrides(input.env);
  const git = deps.git ?? gitRunner(env);
  const { repoRoot, commonDir } = findPrimary(git, input.cwd);
  const repoKey = findRepoKey(repoRoot, deps.loadRepos ?? loadReposYaml);
  let holder: string;
  try { holder = deriveTreehouseLeaseHolder(repoKey, input.ticket); } catch { throw new WorktreeSelectionError("key"); }
  const treehouse = deps.treehouse ?? new TreehouseClient({ env, protocol: "validated-json" });
  const inspect = () => {
    const snapshot = treehouse.inspectAvailability(repoRoot);
    const matching = snapshot.entries.filter(row => row.leased && row.leaseHolder === holder);
    return { ...snapshot, matching };
  };
  let snapshot: ReturnType<typeof inspect>;
  try { snapshot = inspect(); } catch { throw new WorktreeSelectionError("treehouse"); }
  if (snapshot.matching.length > 1) throw new WorktreeSelectionError("duplicates");
  const existing = snapshot.matching[0];
  let lease: Partial<TreehouseLeaseEvidence> & { path: string };
  if (existing) lease = existing;
  else {
    if (!snapshot.hasAvailable) throw new WorktreeSelectionError("full", false, {repoKey, repoRoot});
    if (input.dryRun) return { kind: "would-acquire", repoRoot };
    try {
      const acquired = treehouse.getLease(repoRoot, holder, { noFetch: true });
      const { matching } = inspect();
      if (matching.length !== 1 || matching[0]!.path !== acquired.path || matching[0]!.leaseId !== acquired.leaseId) throw new Error("unverified lease");
      lease = matching[0]!;
    } catch { throw new WorktreeSelectionError("allocation", true); }
  }
  const kind = existing ? "reused" : "acquired";
  let cwd: string;
  try {
    cwd = physical(lease.path);
    const selected = checkout(git, cwd);
    if (cwd === repoRoot || selected.root !== cwd || selected.commonDir !== commonDir || !registeredRoots(git, repoRoot).includes(cwd)) throw new Error("wrong checkout");
  } catch { throw new WorktreeSelectionError("checkout", !existing); }
  if (lease.leaseId && lease.leaseHolder === holder)
    input.onLease?.({ repoKey, ticket: input.ticket, path: cwd, leaseId: lease.leaseId, leaseHolder: holder });
  const branch = currentBranch(git, cwd);
  if (input.dryRun) return { kind, repoRoot, cwd, branch };

  // A retained checkout may already belong to a running worker. Admit the
  // physical target before inspecting the ticket link or switching branches.
  input.beforeSwitch?.(cwd);
  let linked: string | undefined;
  try {
    const ticket = (deps.ticket ?? (id => new TicketStore(undefined, {}, false).get(id)))(input.ticket);
    const links = ticket?.id === input.ticket ? ticket.linkedBranches?.filter(link => link.repo === repoKey) : undefined;
    if (links && links.length > 1) throw new Error("ambiguous linked branch");
    linked = links?.[0]?.branch;
  } catch { return { kind, repoRoot, cwd, branch, warning: "The ticket branch could not be read; the checkout was not switched." }; }
  return { kind, repoRoot, cwd, ...(linked ? selectBranch(git, cwd, branch, linked) : { branch }) };
}

export async function selectWithSweep(input: Parameters<typeof resolveTrackedWorktree>[0], deps?: TrackedWorktreeDependencies) {
  try { return resolveTrackedWorktree(input, deps); }
  catch (error) {
    if (input.dryRun || !(error instanceof WorktreeSelectionError) || !error.fullRepo) throw error;
    const {repoKey, repoRoot} = error.fullRepo;
    const result = await sweepFull(repoKey, repoRoot);
    if (result === "skip") throw error;
    if (result === "inspect") {
      try { return resolveTrackedWorktree(input, deps); }
      catch (next) { if (!(next instanceof WorktreeSelectionError) || next.kind !== "full") throw next; }
    }
    throw new WorktreeSelectionError("sweep");
  }
}

export function trackedWorktreeNotStarted(error: unknown): string {
  const kind = error instanceof WorktreeSelectionError ? error.kind : "treehouse";
  const possibleLease = error instanceof WorktreeSelectionError && error.mayHaveLeased;
  const reasons: Record<Failure, string> = {
    repository: "A primary Git repository could not be found from the current directory",
    key: "The repository key could not be determined uniquely",
    treehouse: "Treehouse was unavailable or its pool status could not be read",
    sweep: "The Treehouse pool was full and automatic inspection did not confirm an available worktree",
    full: "The Treehouse pool has no available worktree for this ticket",
    duplicates: "More than one worktree is leased to this ticket",
    checkout: "The selected path could not be verified as a linked checkout of this repository",
    allocation: "Treehouse did not confirm a unique lease after the allocation request",
  };
  return "Session not started: no runtime process or deployment record was created.\n" + formatBoundedFiveFieldDiagnostic({
    condition: `Ticket worktree selection did not finish${possibleLease ? "; a lease may remain" : "; PA requested no new lease"}`,
    source: "Tracked launch worktree lookup",
    reason: reasons[kind],
    correction: kind === "sweep" ? "Run worktree-return preview with the same PA command (impact: read-only; actor: operator; approval: not required; prerequisite: this repository)"
      : kind === "repository" ? "Locate the intended repository (impact: read-only; actor: operator; approval: none; prerequisite: a Git checkout)"
      : kind === "key" ? "Inspect the repository keys (impact: read-only; actor: operator; approval: none; prerequisite: access to the PA configuration)"
      : kind === "treehouse" ? "Ask the operator to verify Treehouse (impact: none; actor: requester; approval: none to ask; prerequisite: access to the operator)"
      : "Run treehouse status (impact: read-only; actor: operator; approval: none; prerequisite: this repository and Treehouse)",
    resumeAction: possibleLease ? "Retry only after the existing pool and checkout are verified; lease selection is checked again"
      : kind === "repository" ? "Retry from the intended Git checkout; repository and pool selection are checked again"
      : "Retry only after the reported issue is resolved; worktree selection is checked again",
  });
}
