// PAP-433 P1: shared, strictly read-only worktree-return eligibility. Checks run
// in the approved order and the first failure decides the verdict, with exactly
// one actionable reason. Any observation that cannot be made gives
// needs-review; an unknown is never "ready". Nothing here writes Git, Treehouse,
// ticket, registry or worktree-return state: every Git read runs in the vetted
// environment of read-env.ts, the checkout and its submodules are authenticated
// physically (checkout.ts) and ignored directories are covered entry by entry
// (coverage.ts).
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { assertSupportedGitMetadataRead } from "../deploy/local-git-effects.js";
import { deriveTreehouseLeaseHolder } from "../deploy/treehouse.js";
import { authenticateLinkedCheckout, authenticatePrimaryRepository, CheckoutIdentityError, identityUnchanged, observeSubmodule, type CheckoutIdentity } from "./checkout.js";
import { coverageGapReason, ignoredPathGap, MAX_COVERAGE_ENTRIES } from "./coverage.js";
import { assertControlledGitConfigFile, gitReader, isInstance, ReadEnvironmentError, type GitRead } from "./read-env.js";
import type { WorktreeBinding } from "./state.js";

export type WorktreeReturnVerdict = "ready" | "generated-to-move" | "in-use" | "wait" | "needs-review";

/** Treehouse status fields that report activity or trouble on a slot; any of them keeps the slot out of "ready". */
export const TREEHOUSE_ATTENTION_FIELDS = ["locked", "destroying", "blocked", "caught", "pending_process", "pending_thread", "owner_pid", "branch_error", "recovery_reason", "recovery_backup"] as const;
export type TreehouseAttentionField = typeof TREEHOUSE_ATTENTION_FIELDS[number];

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
  /** Attention fields Treehouse reported as set for this slot. */
  readonly attention?: readonly TreehouseAttentionField[];
}

/** Deployment registry row projection used only for the in-use veto. */
export interface CheckoutOwnerObservation {
  readonly deployId: string;
  readonly status: string;
  readonly pid?: number;
  readonly paths: readonly string[];
}

export interface EligibilityInput {
  readonly explicitSelection?: boolean;
  readonly repoKey: string;
  /** Canonical repository root holding the local target branch. */
  readonly repoRoot: string;
  /** Local integration target branch, never fetched. */
  readonly targetBranch: string;
  readonly record?: (value: string | Buffer) => void;
  readonly slot: PoolSlotObservation;
  /** The same status read the slot came from. */
  readonly pool: readonly PoolSlotObservation[];
  readonly bindings: readonly WorktreeBinding[];
  readonly manualNix?: boolean;
  readonly manifest: readonly string[];
  /** Returns the ticket status; throws or returns undefined when it cannot be read. */
  readonly ticketStatus: (ticket: string) => string | undefined;
  /** Running-deployment rows; throws when the registry cannot be read. */
  readonly owners: () => readonly CheckoutOwnerObservation[];
  readonly processAlive?: (pid: number) => boolean;
  /** Source of PATH for Git subprocesses; nothing else is inherited (see gitReadEnv). */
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
  /** Covered ignored paths that a return would move reversibly. */
  readonly generated: readonly string[];
}

const TERMINAL = new Set(["done", "cancelled", "rejected"]);
const FINISHED_DEPLOYMENT = new Set(["success", "partial", "failed", "crashed"]);
const OPERATIONS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_START"] as const;
const LOCKS = ["index.lock", "HEAD.lock"] as const;
const COMMON_LOCKS = ["packed-refs.lock", "config.lock", "shallow.lock"] as const;
const MAX_FIRST_PARENT_COMMITS = 10_000;
const MAX_CHECKOUTS = 256;
const SHA = /^[0-9a-f]{40}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KNOWN_STATE = /^[a-z][a-z-]{0,31}$/;

class Verdict extends Error {
  constructor(readonly verdict: WorktreeReturnVerdict, readonly reason: string) { super(reason); }
}
const review = (reason: string) => new Verdict("needs-review", reason);
class LocalChanges extends Verdict {
  constructor(reason: string) { super("needs-review", reason); }
}

type Git = GitRead;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Runs one observation; failure becomes needs-review naming what was not observed. */
function observe<T>(what: string, run: () => T): T {
  try { return run(); }
  catch (error) {
    if (isInstance(error, Verdict)) throw error;
    if (isInstance(error, CheckoutIdentityError)) throw review(error.reason);
    if (isInstance(error, ReadEnvironmentError)) throw review(error.kind === "configuration" ? `unsupported Git configuration for ${what}` : `could not observe ${what}`);
    throw review(`could not observe ${what}`);
  }
}

const exists = (path: string): boolean => {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
};
const status1 = (error: unknown): boolean => (error as { status?: unknown }).status === 1;
const text = (raw: Buffer): string => utf8.decode(raw);

/** One checkout in the slot: the worktree itself or a recursively initialized submodule. */
interface Checkout {
  /** Repository-relative prefix ("" for the slot itself, "mods/alpha/" for a submodule). */
  readonly prefix: string;
  readonly identity: CheckoutIdentity;
  /** Pinned gitlink commit for submodules. */
  readonly pinned?: string;
}

interface IndexEntry { readonly tag: string; readonly mode: string; readonly oid: string; readonly stage: string; readonly path: string }

/** NUL-separated records decoded losslessly; a non-UTF-8 path is an unsupported path. */
function records(raw: Buffer): string[] {
  const rows: string[] = [];
  for (let start = 0; start < raw.length;) {
    const end = raw.indexOf(0, start);
    if (end < 0) throw review("Git reported a truncated listing");
    try { rows.push(utf8.decode(raw.subarray(start, end))); }
    catch { throw review("Git reported a path that cannot be represented exactly"); }
    start = end + 1;
  }
  return rows;
}

function readIndex(git: Git, dir: string): IndexEntry[] {
  return records(git(["ls-files", "-v", "--stage", "-z"], dir)).map(row => {
    const match = /^(\S) (\d{6}) ([0-9a-f]{40}) (\d)\t(.+)$/s.exec(row);
    if (!match) throw new Error("unexpected index row");
    return { tag: match[1]!, mode: match[2]!, oid: match[3]!, stage: match[4]!, path: match[5]! };
  });
}

function declaredSubmodules(git: Git, dir: string): Set<string> {
  if (!exists(join(dir, ".gitmodules"))) return new Set();
  if (!lstatSync(join(dir, ".gitmodules")).isFile()) throw new Error(".gitmodules is not a regular file");
  try {
    const out = text(git(["config", "--file", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.path$"], dir));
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
    generated.length = 0;
    if (isInstance(error, Verdict)) return result(error.verdict, error.reason);
    return result("needs-review", "could not complete the eligibility check");
  }
}

function observedGit(input: Pick<EligibilityInput, "gitEnv" | "record">): GitRead {
  const read = observe("the Git read environment", () => gitReader(input.gitEnv ?? process.env));
  return (args, cwd) => {
    const result = read(args, cwd);
    input.record?.(JSON.stringify([cwd, args]));
    input.record?.(result);
    return result;
  };
}

function check(input: EligibilityInput, facts: { ticket?: string; branch?: string; tip?: string; proof?: string }, generated: string[]): string {
  const { slot, repoKey } = input;
  const git = observedGit(input);

  // 1. Binding recorded while the checkout was in use (never inferred here).
  if (!slot.leased || !slot.leaseId || !slot.leaseHolder) throw review("slot is not leased");
  const forPath = input.bindings.filter(row => row.repoKey === repoKey && row.path === slot.path);
  const binding = forPath.find(row => row.leaseId === slot.leaseId);
  if (!binding) {
    if (forPath.length) throw review("The recorded binding belongs to an earlier lease of this slot. Keep the checkout leased for operator review.");
    throw review("No binding was recorded for this lease. Keep the checkout leased for operator review.");
  }
  facts.ticket = binding.ticket;
  if (!binding.branch) throw review("The recorded binding has no branch. Keep the checkout leased for operator review.");
  facts.branch = binding.branch;

  // 2. Unique holder and the exact lease ID at the bound path (authenticated lease).
  let expectedHolder: string;
  try { expectedHolder = deriveTreehouseLeaseHolder(repoKey, binding.ticket); }
  catch { throw review("binding ticket or repository is malformed"); }
  if (binding.leaseHolder !== expectedHolder || slot.leaseHolder !== expectedHolder) throw review("lease holder does not match the bound ticket");
  const holders = input.pool.filter(row => row.leaseHolder === expectedHolder);
  if (holders.length !== 1) throw review(`the bound ticket's lease holder has ${holders.length} leases`);
  if (input.pool.filter(row => row.path === slot.path).length !== 1) throw review("Treehouse reports this path more than once");
  if (holders[0]!.path !== binding.path || holders[0]!.leaseId !== binding.leaseId) throw review("stale lease: lease ID at the bound path changed");
  // LOCKED also covers an administrative lock. Name a Git lock only
  // when independently observed in this authenticated slot's gitdir.
  if (slot.state === "locked" && slot.attention?.includes("locked")) {
    const primary = observe("the repository root", () => authenticatePrimaryRepository(git, input.repoRoot));
    const identity = observe("the checkout", () => authenticateLinkedCheckout(git, primary, slot.path));
    input.record?.(identity.fingerprint);
    const lock = observe("Git lock", () => LOCKS.find(name => exists(join(identity.gitDir, name))));
    if (!identityUnchanged(identity)) throw review("checkout changed during inspection");
    if (lock) throw review("Git lock " + lock);
  }
  if (slot.state !== "leased") throw review(`Treehouse reports state ${slot.state && KNOWN_STATE.test(slot.state) ? slot.state : "unknown"} for a leased slot`);
  if (slot.attention?.length) throw review(`Treehouse reports ${slot.attention[0]} for the slot`);

  // 3. Terminal ticket, otherwise wait.
  const status = observe(`ticket ${binding.ticket}`, () => input.ticketStatus(binding.ticket));
  if (status === undefined) throw review(`could not observe ticket ${binding.ticket}`);
  if (!input.explicitSelection && !TERMINAL.has(status)) throw new Verdict("wait", `ticket is ${KNOWN_STATE.test(status) ? status : "in an unrecognized status"}`);

  const { primary, checkouts, tip } = inspectCheckout(input, git, generated, binding.branch, facts);

  // 10. Integration against the local target branch: ancestry or strict squash.
  if (binding.branch === input.targetBranch) throw review("bound branch is the integration target");
  const target = observe(`target branch ${input.targetBranch}`, () => text(git(["rev-parse", "--verify", "--end-of-options", `refs/heads/${input.targetBranch}^{commit}`], input.repoRoot)).trim());
  if (!SHA.test(target)) throw review(`could not observe target branch ${input.targetBranch}`);
  const proof = observe("integration", () => integrationProof(git, input.repoRoot, tip, target));
  if (proof.kind === "proven") facts.proof = proof.proof;
  else if (proof.kind === "tree-without-parent") throw review("exact tree without matching parent");
  else if (status === "done") throw new Verdict("wait", `done, not integrated into ${input.targetBranch}`);
  else throw review(`${status}, not integrated`);

  if (!input.explicitSelection && status !== "done") throw review(`${status}, integrated`);

  // 11. Idle: Treehouse reports zero processes and no deployment uses the checkout.
  if (slot.processes === undefined) throw review("Treehouse did not report processes");
  if (slot.processes > 0) throw new Verdict("in-use", `${slot.processes} process${slot.processes === 1 ? "" : "es"} running in the checkout`);
  const owners = observe("deployment registry", () => input.owners());
  const alive = input.processAlive ?? defaultProcessAlive;
  const deployments = new Set<string>();
  for (const owner of owners) {
    if (!owner || typeof owner.deployId !== "string" || !TOKEN.test(owner.deployId) || typeof owner.status !== "string" || !Array.isArray(owner.paths)
      || (owner.pid !== undefined && (!Number.isSafeInteger(owner.pid) || owner.pid <= 0))) throw review("a deployment registry row is malformed");
    if (deployments.has(owner.deployId)) throw review(`deployment ${owner.deployId} appears more than once in the registry`);
    deployments.add(owner.deployId);
    if (!observe(`deployment ${owner.deployId} checkout`, () => owner.paths.some(path => usesCheckout(path, slot.path)))) continue;
    if (!FINISHED_DEPLOYMENT.has(owner.status)) throw new Verdict("in-use", `deployment ${owner.deployId} is ${KNOWN_STATE.test(owner.status) ? owner.status : "in an unrecognized state"} in the checkout`);
    if (owner.pid !== undefined && observe(`process ${owner.pid}`, () => alive(owner.pid!))) throw new Verdict("in-use", `deployment ${owner.deployId} process ${owner.pid} is still running`);
  }

  // Every identity observed above must still be the same physical directory.
  if (![primary, ...checkouts.map(c => c.identity)].every(identityUnchanged)) throw review("checkout changed during inspection");

  return generated.length ? `integrated; ${generated.length} generated path${generated.length === 1 ? "" : "s"} to move` : "integrated, clean and idle";
}

type CheckoutInput = Pick<EligibilityInput, "repoRoot" | "targetBranch" | "gitEnv" | "record" | "manifest" | "manualNix"> & {
  readonly slot: Pick<PoolSlotObservation, "path" | "leased">;
};

/** Provider availability is an upper bound. Reuse the authenticated reads,
 * including nested checkouts, without granting permission to move any file. */
export function checkUnleasedCheckout(input: Omit<CheckoutInput, "manifest" | "manualNix">): "clean" | "dirty" | "unverified" | "changed" {
  if (input.slot.leased) return "unverified";
  try {
    const { primary, checkouts } = inspectCheckout({ ...input, manifest: [], manualNix: false }, observedGit(input), []);
    return [primary, ...checkouts.map(c => c.identity)].every(identityUnchanged) ? "clean" : "changed";
  } catch (error) {
    if (isInstance(error, Verdict)) {
      input.record?.(error.reason);
      if (error.reason === "checkout changed during inspection") return "changed";
      if (isInstance(error, LocalChanges)) return "dirty";
    }
    return "unverified";
  }
}

function inspectCheckout(input: CheckoutInput, git: GitRead, generated: string[], branch?: string, facts?: { tip?: string }) {
  const { slot } = input;
  // Authenticate the physical checkout before trusting any Git observation from it.
  const primary = observe("the repository root", () => authenticatePrimaryRepository(git, input.repoRoot));
  const top: Checkout = { prefix: "", identity: observe("the checkout", () => authenticateLinkedCheckout(git, primary, slot.path)) };
  input.record?.(top.identity.fingerprint);
  const configs = new Set<string>();
  const vetConfig = (identity: CheckoutIdentity, what: string) => observe(what, () => {
    for (const file of [join(identity.commonDir, "config"), join(identity.gitDir, "config.worktree")]) {
      if (configs.has(file)) continue;
      configs.add(file);
      assertControlledGitConfigFile(git, file, identity.dir);
    }
  });
  vetConfig(primary, "the repository");
  vetConfig(top.identity, "the checkout");

  // A returned slot may be detached. A lease must match its binding.
  if (branch) {
    const head = observe("HEAD", () => {
      try { return text(git(["symbolic-ref", "--quiet", "HEAD"], slot.path)).trim(); }
      catch (error) { if (status1(error)) return undefined; throw error; }
    });
    if (head === undefined) throw review("detached HEAD; binding expects a branch");
    if (head !== `refs/heads/${branch}`) throw review("branch differs from binding");
  }
  const tip = observe("HEAD commit", () => text(git(["rev-parse", "--verify", "HEAD^{commit}"], slot.path)).trim());
  if (!SHA.test(tip)) throw review("could not observe HEAD commit");
  if (facts) facts.tip = tip;

  // Discover the slot and its initialized submodules (read-only) for checks 5-9.
  // Each checkout's operation state and locks are checked before its index is read,
  // so a lock is reported ahead of a secondary read failure in the same checkout.
  const label = (c: Checkout) => c.prefix ? ` in submodule ${c.prefix.slice(0, -1)}` : "";
  const assertQuiet = (checkout: Checkout) => observe(`Git state${label(checkout)}`, () => {
    const { gitDir, commonDir } = checkout.identity;
    for (const name of OPERATIONS) if (exists(join(gitDir, name))) throw review(`Git operation ${name} in progress${label(checkout)}`);
    for (const name of LOCKS) if (exists(join(gitDir, name))) throw review(`Git lock ${name}${label(checkout)}`);
    for (const name of COMMON_LOCKS) if (exists(join(commonDir, name))) throw review(`Git lock ${name}${label(checkout)}`);
    if (!checkout.prefix) {
      if (exists(join(gitDir, "locked"))) throw review("Treehouse reports locked for the slot");
      // Pending updates of the bound branch or the integration target.
      const refs = branch ? [branch, input.targetBranch] : [input.targetBranch];
      for (const ref of refs) {
        if (exists(join(commonDir, "refs", "heads", `${ref}.lock`))) throw review(`Git lock refs/heads/${ref}.lock`);
      }
    }
  });
  const checkouts: Checkout[] = [top];
  const indexes = new Map<Checkout, IndexEntry[]>();
  const uninitialized: string[] = [];
  const seen = new Set<string>([top.identity.dir, top.identity.gitDir]);
  for (let i = 0; i < checkouts.length; i += 1) {
    const checkout = checkouts[i]!;
    assertQuiet(checkout);
    if (checkout.prefix) vetConfig(checkout.identity, `submodule ${checkout.prefix.slice(0, -1)}`);
    const index = observe(`index${label(checkout)}`, () => readIndex(git, checkout.identity.dir));
    indexes.set(checkout, index);
    for (const entry of index) {
      if (entry.mode !== "160000") continue;
      const where = `${checkout.prefix}${entry.path}`;
      if (entry.stage !== "0") throw review(`unmerged index entry ${where}`);
      const observed = observe(`submodule ${where}`, () => observeSubmodule(git, checkout.identity, entry.path, where));
      if (observed.state === "uninitialized") { uninitialized.push(where); continue; }
      const { identity } = observed;
      input.record?.(identity.fingerprint);
      if (seen.has(identity.dir) || seen.has(identity.gitDir)) throw review(`submodule ${where} repeats another checkout's directory`);
      seen.add(identity.dir).add(identity.gitDir);
      if (checkouts.length >= MAX_CHECKOUTS) throw review("too many nested submodules to inspect");
      checkouts.push({ prefix: `${where}/`, identity, pinned: entry.oid });
    }
  }

  // 6. Index flags; gitlinks only when declared (validated in 7); no clean/process filters.
  for (const checkout of checkouts) {
    const declared = observe(`.gitmodules${label(checkout)}`, () => declaredSubmodules(git, checkout.identity.dir));
    for (const entry of indexes.get(checkout)!) {
      const where = `${checkout.prefix}${entry.path}`;
      if (entry.stage !== "0") throw review(`unmerged index entry ${where}`);
      if (entry.tag !== "H") throw review(entry.tag === "S" || entry.tag === "s" ? `skip-worktree flag on ${where}` : entry.tag === "h" ? `assume-unchanged flag on ${where}` : `index flag on ${where}`);
      if (entry.mode === "160000") { if (!declared.has(entry.path)) throw review(`gitlink ${where} is not declared in .gitmodules`); continue; }
      if (!["100644", "100755", "120000"].includes(entry.mode)) throw review(`unsupported index mode ${entry.mode} for ${where}`);
    }
    observe(`Git filters${label(checkout)}`, () => {
      try { assertSupportedGitMetadataRead(checkout.identity.dir, git); }
      catch { throw review(`unsupported Git clean/process filter${label(checkout)}`); }
    });
  }

  // 7. Recursively initialized submodules checked out at their pinned commits.
  if (uninitialized.length) throw review(`submodule ${uninitialized[0]} is not initialized`);
  for (const checkout of checkouts.slice(1)) {
    const at = observe(`submodule ${checkout.prefix.slice(0, -1)}`, () => text(git(["rev-parse", "--verify", "HEAD^{commit}"], checkout.identity.dir)).trim());
    if (at !== checkout.pinned) throw review(`submodule ${checkout.prefix.slice(0, -1)} is not at its pinned commit`);
  }

  // 8 and 9. No tracked or untracked source changes; every ignored path, and every
  // descendant of an ignored directory, is covered by the manifest.
  const ignored: { checkout: Checkout; record: string }[] = [];
  for (const checkout of checkouts) {
    const rows = observe(`status${label(checkout)}`, () => records(git(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=dirty"], checkout.identity.dir)));
    for (let i = 0; i < rows.length; i += 1) {
      const record = rows[i]!;
      const kind = record[0];
      if (kind === "!") { ignored.push({ checkout, record: record.slice(2) }); continue; }
      if (kind === "2") i += 1; // rename/copy carries the original path as the next record
      const path = kind === "?" ? record.slice(2) : record.split(" ").slice(kind === "1" ? 8 : kind === "2" ? 9 : 10).join(" ");
      const where = `${checkout.prefix}${path}`;
      if (checkout.prefix) throw new LocalChanges(`submodule ${checkout.prefix.slice(0, -1)} has changes (${where})`);
      throw new LocalChanges(kind === "?" ? `untracked file ${where}` : `uncommitted change ${where}`);
    }
  }
  const budget = { left: MAX_COVERAGE_ENTRIES, record: input.record, manualNix: input.manualNix === true };
  for (const { checkout, record } of ignored) {
    const gap = ignoredPathGap(input.manifest, checkout.identity.dir, checkout.prefix, record, budget);
    if (gap?.kind === "unmatched") throw new LocalChanges(coverageGapReason(gap));
    if (gap) throw review(coverageGapReason(gap));
    generated.push(`${checkout.prefix}${record}`);
  }

  return { primary, checkouts, tip };
}

/** A registry path uses the checkout when it is the checkout or inside it, physically.
 * A path that no longer exists is compared lexically; any other failure is unknown. */
function usesCheckout(path: string, checkout: string): boolean {
  if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || path.includes("\0")) throw new Error("malformed registry path");
  let physical: string;
  try { physical = realpathSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; physical = resolve(path); }
  return [physical, resolve(path)].some(candidate => candidate === checkout || candidate.startsWith(`${checkout}/`));
}

type Proof = { kind: "proven"; proof: string } | { kind: "tree-without-parent" } | { kind: "not-integrated" };

/** Strict proof: tip is an ancestor of target, or a first-parent target commit C
 * since the merge base has C^1 == merge-base(tip, target) and C^{tree} == tip^{tree}.
 * Missing local objects fail (lazy fetch is disabled in the read environment). */
export function integrationProof(git: Git, repoRoot: string, tip: string, target: string): Proof {
  try { git(["merge-base", "--is-ancestor", tip, target], repoRoot); return { kind: "proven", proof: `ancestor ${target}` }; }
  catch (error) { if (!status1(error)) throw error; }
  let base: string;
  try { base = text(git(["merge-base", tip, target], repoRoot)).trim(); }
  catch (error) { if (status1(error)) return { kind: "not-integrated" }; throw error; }
  if (!SHA.test(base)) throw new Error("malformed merge base");
  const tipTree = text(git(["rev-parse", "--verify", `${tip}^{tree}`], repoRoot)).trim();
  const rows = text(git(["log", "--first-parent", `--max-count=${MAX_FIRST_PARENT_COMMITS + 1}`, "--format=%H %T %P", `${base}..${target}`], repoRoot)).split("\n").filter(Boolean);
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
  if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform !== "linux" || !exists("/proc/self/stat")) throw new Error("process liveness unknown");
  return exists(`/proc/${pid}`);
}
