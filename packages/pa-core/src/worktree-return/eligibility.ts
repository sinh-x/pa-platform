// PAP-433 P1: shared, strictly read-only worktree-return eligibility. Checks run
// in the approved order and the first failure decides the verdict, with exactly
// one actionable reason. Any observation that cannot be made gives
// needs-review; an unknown is never "ready". Nothing here writes Git, Treehouse,
// ticket, registry or worktree-return state.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { assertSupportedGitMetadataRead, LOCAL_GIT_CONTROL_FLAGS } from "../deploy/local-git-effects.js";
import { deriveTreehouseLeaseHolder } from "../deploy/treehouse.js";
import { manifestMatches, type WorktreeBinding } from "./state.js";

export type WorktreeReturnVerdict = "ready" | "generated-to-move" | "in-use" | "wait" | "needs-review";

/** One Treehouse pool row from a single status read. */
export interface PoolSlotObservation {
  readonly path: string;
  readonly leased: boolean;
  readonly leaseId?: string;
  readonly leaseHolder?: string;
  /** Raw Treehouse status (`leased`, `available`, ...); undefined when not reported. */
  readonly state?: string;
  /** Process count; undefined when not reported. */
  readonly processes?: number;
}

/** Deployment registry row projection used only for the in-use veto. */
export interface CheckoutOwnerObservation {
  readonly deployId: string;
  readonly status: string;
  readonly pid?: number;
  readonly paths: readonly string[];
}

export interface EligibilityInput {
  readonly repoKey: string;
  /** Canonical repository root holding the local target branch. */
  readonly repoRoot: string;
  /** Local integration target branch, never fetched. */
  readonly targetBranch: string;
  readonly slot: PoolSlotObservation;
  /** The same status read the slot came from. */
  readonly pool: readonly PoolSlotObservation[];
  readonly bindings: readonly WorktreeBinding[];
  readonly manifest: readonly string[];
  /** Returns the ticket status; throws or returns undefined when it cannot be read. */
  readonly ticketStatus: (ticket: string) => string | undefined;
  /** Running-deployment rows; throws when the registry cannot be read. */
  readonly owners: () => readonly CheckoutOwnerObservation[];
  readonly processAlive?: (pid: number) => boolean;
  /** Environment for Git subprocesses; repository-redirecting GIT_* keys are dropped. */
  readonly gitEnv?: NodeJS.ProcessEnv;
}

export interface EligibilityResult {
  readonly path: string;
  readonly ticket?: string;
  readonly branch?: string;
  readonly tip?: string;
  /** `ancestor <target>` or `squash <C>` once integration is proven. */
  readonly proof?: string;
  readonly verdict: WorktreeReturnVerdict;
  readonly reason: string;
  /** Manifest-matched ignored paths that a return would move reversibly. */
  readonly generated: readonly string[];
}

const TERMINAL = new Set(["done", "cancelled", "rejected"]);
const FINISHED_DEPLOYMENT = new Set(["success", "partial", "failed", "crashed"]);
const OPERATIONS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_START"] as const;
const LOCKS = ["index.lock", "HEAD.lock"] as const;
const COMMON_LOCKS = ["packed-refs.lock", "config.lock", "shallow.lock"] as const;
const MAX_FIRST_PARENT_COMMITS = 10_000;
const SHA = /^[0-9a-f]{40}$/;

class Verdict extends Error {
  constructor(readonly verdict: WorktreeReturnVerdict, readonly reason: string) { super(reason); }
}
const review = (reason: string) => new Verdict("needs-review", reason);

type Git = (args: readonly string[], cwd: string) => Buffer;

function gitRunner(env: NodeJS.ProcessEnv): Git {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|REPLACE_REF_BASE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|OPTIONAL_LOCKS)$/.test(key)));
  return (args, cwd) => execFileSync("git", ["--no-optional-locks", "--no-replace-objects", ...LOCAL_GIT_CONTROL_FLAGS, "-c", "core.untrackedCache=false", ...args],
    { cwd, env: clean, timeout: 15_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

/** Runs one observation; failure becomes needs-review naming what was not observed. */
function observe<T>(what: string, run: () => T): T {
  try { return run(); }
  catch (error) { if (error instanceof Verdict) throw error; throw review(`could not observe ${what}`); }
}

const exists = (path: string): boolean => {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
};
const status1 = (error: unknown): boolean => (error as { status?: unknown }).status === 1;

/** One checkout in the slot: the worktree itself or a recursively initialized submodule. */
interface Checkout {
  /** Repository-relative prefix ("" for the slot itself, "mods/alpha/" for a submodule). */
  readonly prefix: string;
  readonly dir: string;
  readonly gitDir: string;
  readonly commonDir: string;
  /** Pinned gitlink commit for submodules. */
  readonly pinned?: string;
}

interface IndexEntry { readonly tag: string; readonly mode: string; readonly oid: string; readonly stage: string; readonly path: string }

function readIndex(git: Git, dir: string): IndexEntry[] {
  const raw = git(["ls-files", "-v", "--stage", "-z"], dir);
  const rows: IndexEntry[] = [];
  for (let start = 0; start < raw.length;) {
    const end = raw.indexOf(0, start);
    if (end < 0) throw new Error("truncated index listing");
    const match = /^(\S) (\d{6}) ([0-9a-f]{40}) (\d)\t(.+)$/s.exec(raw.subarray(start, end).toString("utf8"));
    if (!match) throw new Error("unexpected index row");
    rows.push({ tag: match[1]!, mode: match[2]!, oid: match[3]!, stage: match[4]!, path: match[5]! });
    start = end + 1;
  }
  return rows;
}

function gitDirs(git: Git, dir: string): { gitDir: string; commonDir: string } {
  const [gitDir, commonDir] = git(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], dir).toString("utf8").trim().split("\n");
  if (!gitDir || !commonDir) throw new Error("missing git dirs");
  return { gitDir, commonDir };
}

function declaredSubmodules(git: Git, dir: string): Set<string> {
  if (!existsSync(join(dir, ".gitmodules"))) return new Set();
  try {
    const out = git(["config", "--file", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.path$"], dir).toString("utf8");
    return new Set(out.split("\0").filter(Boolean).map(row => row.slice(row.indexOf("\n") + 1)));
  } catch (error) { if (status1(error)) return new Set(); throw error; }
}

/** Evaluates one slot. Exactly one verdict and one reason; never writes. */
export function evaluateWorktreeReturn(input: EligibilityInput): EligibilityResult {
  const { slot } = input;
  const facts: { ticket?: string; branch?: string; tip?: string; proof?: string } = {};
  const generated: string[] = [];
  const result = (verdict: WorktreeReturnVerdict, reason: string): EligibilityResult =>
    Object.freeze({ path: slot.path, ...facts, verdict, reason, generated: Object.freeze([...generated]) });
  try {
    const reason = check(input, facts, generated);
    return result(generated.length ? "generated-to-move" : "ready", reason);
  } catch (error) {
    if (error instanceof Verdict) { generated.length = 0; return result(error.verdict, error.reason); }
    generated.length = 0;
    return result("needs-review", "could not complete the eligibility check");
  }
}

function check(input: EligibilityInput, facts: { ticket?: string; branch?: string; tip?: string; proof?: string }, generated: string[]): string {
  const { slot, repoKey } = input;
  const git = gitRunner(input.gitEnv ?? process.env);

  // 1. Binding recorded while the checkout was in use (never inferred here).
  if (!slot.leased || !slot.leaseId || !slot.leaseHolder) throw review("slot is not leased");
  const forPath = input.bindings.filter(row => row.repoKey === repoKey && row.path === slot.path);
  const binding = forPath.find(row => row.leaseId === slot.leaseId);
  if (!binding) {
    if (forPath.length) throw review(`stale binding: recorded lease ${forPath[forPath.length - 1]!.leaseId} no longer holds this slot - run adopt`);
    throw review("no recorded binding - run adopt");
  }
  facts.ticket = binding.ticket;
  if (!binding.branch) throw review("binding has no branch - run adopt");
  facts.branch = binding.branch;

  // 2. Unique holder and the exact lease ID at the bound path (authenticated lease).
  let expectedHolder: string;
  try { expectedHolder = deriveTreehouseLeaseHolder(repoKey, binding.ticket); }
  catch { throw review("binding ticket or repository is malformed"); }
  if (binding.leaseHolder !== expectedHolder || slot.leaseHolder !== expectedHolder) throw review(`lease holder ${slot.leaseHolder} does not match ${expectedHolder}`);
  const holders = input.pool.filter(row => row.leaseHolder === expectedHolder);
  if (holders.length !== 1) throw review(`holder ${expectedHolder} has ${holders.length} leases`);
  if (holders[0]!.path !== binding.path || holders[0]!.leaseId !== binding.leaseId) throw review("stale lease: lease ID at the bound path changed");
  if (slot.state !== "leased") throw review(`Treehouse reports state ${slot.state ?? "unknown"} for a leased slot`);

  // 3. Terminal ticket, otherwise wait.
  const status = observe(`ticket ${binding.ticket}`, () => input.ticketStatus(binding.ticket));
  if (status === undefined) throw review(`could not observe ticket ${binding.ticket}`);
  if (!TERMINAL.has(status)) throw new Verdict("wait", `ticket is ${status}`);

  // 4. Symbolic HEAD on the bound branch.
  const head = observe("HEAD", () => {
    try { return git(["symbolic-ref", "--quiet", "HEAD"], slot.path).toString("utf8").trim(); }
    catch (error) { if (status1(error)) return undefined; throw error; }
  });
  if (head === undefined) throw review("detached HEAD; binding expects a branch");
  if (head !== `refs/heads/${binding.branch}`) throw review("branch differs from binding");
  const tip = observe("HEAD commit", () => git(["rev-parse", "--verify", "HEAD^{commit}"], slot.path).toString("utf8").trim());
  if (!SHA.test(tip)) throw review("could not observe HEAD commit");
  facts.tip = tip;

  // Discover the slot and its initialized submodules (read-only) for checks 5-9.
  const top = observe("worktree Git directories", () => ({ prefix: "", dir: slot.path, ...gitDirs(git, slot.path) }));
  const checkouts: Checkout[] = [top];
  const indexes = new Map<Checkout, IndexEntry[]>();
  const uninitialized: string[] = [];
  for (let i = 0; i < checkouts.length; i += 1) {
    const checkout = checkouts[i]!;
    const index = observe(`index of ${checkout.prefix || "worktree"}`, () => readIndex(git, checkout.dir));
    indexes.set(checkout, index);
    for (const entry of index) {
      if (entry.mode !== "160000") continue;
      const dir = join(checkout.dir, entry.path);
      const initialized = observe(`submodule ${checkout.prefix}${entry.path}`, () => {
        if (!exists(join(dir, ".git"))) return false;
        return realpathSync(git(["rev-parse", "--show-toplevel"], dir).toString("utf8").trim()) === realpathSync(dir);
      });
      if (!initialized) { uninitialized.push(`${checkout.prefix}${entry.path}`); continue; }
      checkouts.push({ prefix: `${checkout.prefix}${entry.path}/`, dir, pinned: entry.oid, ...observe(`submodule ${checkout.prefix}${entry.path}`, () => gitDirs(git, dir)) });
    }
  }
  const label = (c: Checkout) => c.prefix ? ` in submodule ${c.prefix.slice(0, -1)}` : "";

  // 5. No operation state or locks, including submodule gitdirs.
  for (const checkout of checkouts) {
    observe(`Git state${label(checkout)}`, () => {
      for (const name of OPERATIONS) if (exists(join(checkout.gitDir, name))) throw review(`Git operation ${name} in progress${label(checkout)}`);
      for (const name of LOCKS) if (exists(join(checkout.gitDir, name))) throw review(`Git lock ${name}${label(checkout)}`);
      for (const name of COMMON_LOCKS) if (exists(join(checkout.commonDir, name))) throw review(`Git lock ${name}${label(checkout)}`);
    });
  }

  // 6. Index flags; gitlinks only when declared (validated in 7); no clean/process filters.
  for (const checkout of checkouts) {
    const declared = observe(`.gitmodules${label(checkout)}`, () => declaredSubmodules(git, checkout.dir));
    for (const entry of indexes.get(checkout)!) {
      const where = `${checkout.prefix}${entry.path}`;
      if (entry.stage !== "0") throw review(`unmerged index entry ${where}`);
      if (entry.tag !== "H") throw review(entry.tag === "S" || entry.tag === "s" ? `skip-worktree flag on ${where}` : entry.tag === "h" ? `assume-unchanged flag on ${where}` : `index flag ${entry.tag} on ${where}`);
      if (entry.mode === "160000") { if (!declared.has(entry.path)) throw review(`gitlink ${where} is not declared in .gitmodules`); continue; }
      if (!["100644", "100755", "120000"].includes(entry.mode)) throw review(`unsupported index mode ${entry.mode} for ${where}`);
    }
    observe(`Git filters${label(checkout)}`, () => {
      try { assertSupportedGitMetadataRead(checkout.dir, git); }
      catch { throw review(`unsupported Git clean/process filter${label(checkout)}`); }
    });
  }

  // 7. Recursively initialized submodules checked out at their pinned commits.
  if (uninitialized.length) throw review(`submodule ${uninitialized[0]} is not initialized`);
  for (const checkout of checkouts.slice(1)) {
    const at = observe(`submodule ${checkout.prefix.slice(0, -1)}`, () => git(["rev-parse", "--verify", "HEAD^{commit}"], checkout.dir).toString("utf8").trim());
    if (at !== checkout.pinned) throw review(`submodule ${checkout.prefix.slice(0, -1)} is not at its pinned commit`);
  }

  // 8 and 9. No tracked or untracked source changes; every ignored path is in the manifest.
  const ignored: string[] = [];
  for (const checkout of checkouts) {
    const raw = observe(`status${label(checkout)}`, () => git(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=dirty"], checkout.dir));
    const records = raw.toString("utf8").split("\0");
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      if (!record) continue;
      const kind = record[0];
      if (kind === "!") { ignored.push(`${checkout.prefix}${record.slice(2)}`); continue; }
      if (kind === "2") i += 1; // rename/copy carries the original path as the next record
      const path = kind === "?" ? record.slice(2) : record.split(" ").slice(kind === "1" ? 8 : kind === "2" ? 9 : 10).join(" ");
      const where = `${checkout.prefix}${path}`;
      if (checkout.prefix) throw review(`submodule ${checkout.prefix.slice(0, -1)} has changes (${where})`);
      throw review(kind === "?" ? `untracked file ${where}` : `uncommitted change ${where}`);
    }
  }
  for (const path of ignored) {
    if (!manifestMatches(input.manifest, path)) throw review(`unknown ignored path ${path.replace(/\/+$/, "")}`);
    generated.push(path);
  }

  // 10. Integration against the local target branch: ancestry or strict squash.
  if (binding.branch === input.targetBranch) throw review("bound branch is the integration target");
  const target = observe(`target branch ${input.targetBranch}`, () => git(["rev-parse", "--verify", "--end-of-options", `refs/heads/${input.targetBranch}^{commit}`], input.repoRoot).toString("utf8").trim());
  if (!SHA.test(target)) throw review(`could not observe target branch ${input.targetBranch}`);
  const proof = observe("integration", () => integrationProof(git, input.repoRoot, tip, target));
  if (proof.kind === "proven") facts.proof = proof.proof;
  else if (proof.kind === "tree-without-parent") throw review("exact tree without matching parent");
  else if (status === "done") throw new Verdict("wait", `done, not integrated into ${input.targetBranch}`);
  else throw review(`${status}, not integrated`);

  // 11. Idle: Treehouse reports zero processes and no deployment uses the checkout.
  if (slot.processes === undefined) throw review("Treehouse did not report processes");
  if (slot.processes > 0) throw new Verdict("in-use", `${slot.processes} process${slot.processes === 1 ? "" : "es"} running in the checkout`);
  const owners = observe("deployment registry", () => input.owners());
  const alive = input.processAlive ?? defaultProcessAlive;
  for (const owner of owners) {
    if (!owner.paths.includes(slot.path)) continue;
    if (!FINISHED_DEPLOYMENT.has(owner.status)) throw new Verdict("in-use", `deployment ${owner.deployId} is ${owner.status} in the checkout`);
    if (owner.pid !== undefined && observe(`process ${owner.pid}`, () => alive(owner.pid!))) throw new Verdict("in-use", `deployment ${owner.deployId} process ${owner.pid} is still running`);
  }

  return generated.length ? `integrated; ${generated.length} generated path${generated.length === 1 ? "" : "s"} to move` : "integrated, clean and idle";
}

type Proof = { kind: "proven"; proof: string } | { kind: "tree-without-parent" } | { kind: "not-integrated" };

/** Strict proof: tip is an ancestor of target, or a first-parent target commit C
 * since the merge base has C^1 == merge-base(tip, target) and C^{tree} == tip^{tree}. */
export function integrationProof(git: Git, repoRoot: string, tip: string, target: string): Proof {
  try { git(["merge-base", "--is-ancestor", tip, target], repoRoot); return { kind: "proven", proof: `ancestor ${target}` }; }
  catch (error) { if (!status1(error)) throw error; }
  let base: string;
  try { base = git(["merge-base", tip, target], repoRoot).toString("utf8").trim(); }
  catch (error) { if (status1(error)) return { kind: "not-integrated" }; throw error; }
  if (!SHA.test(base)) throw new Error("malformed merge base");
  const tipTree = git(["rev-parse", "--verify", `${tip}^{tree}`], repoRoot).toString("utf8").trim();
  const rows = git(["log", "--first-parent", `--max-count=${MAX_FIRST_PARENT_COMMITS + 1}`, "--format=%H %T %P", `${base}..${target}`], repoRoot).toString("utf8").split("\n").filter(Boolean);
  if (rows.length > MAX_FIRST_PARENT_COMMITS) throw new Error("integration search exceeded its bound");
  let treeWithoutParent = false;
  for (const row of rows) {
    const [commit, tree, parent] = row.split(" ");
    if (tree !== tipTree) continue;
    if (parent === base) return { kind: "proven", proof: `squash ${commit}` };
    treeWithoutParent = true;
  }
  return treeWithoutParent ? { kind: "tree-without-parent" } : { kind: "not-integrated" };
}

function defaultProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform !== "linux" || !existsSync("/proc/self/stat")) throw new Error("process liveness unknown");
  return exists(`/proc/${pid}`);
}
