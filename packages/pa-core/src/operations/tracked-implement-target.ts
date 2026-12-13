import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { observeTrackedCheckout } from "../deploy/tracked-checkout.js";
import type { ImplementIntent, ImplementReceipt } from "../registry/tracked-implement.js";

// Observations only: no checkout, worktree allocation, fetch, hook, reset,
// command supplied by a worker, or fallback to another target. These checks
// neither grant write authority nor prove the absence of an external writer.
export class ImplementTargetError extends Error {
  constructor(readonly causeCode: "wrong-target" | "dirty-target" | "unverified-target" | "handback-identity-mismatch") { super(causeCode); }
}
const reject = (cause: ImplementTargetError["causeCode"]): never => { throw new ImplementTargetError(cause); };
const commit = /^[0-9a-f]{40}$/;
type Target = Pick<ImplementIntent, "checkout" | "branch" | "startSha">;
function git(cwd: string, args: string[]): Buffer {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" };
  const out = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], { cwd, env, timeout: 3000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  if (out.status !== 0) return reject("unverified-target");
  return out.stdout;
}
function assertHead(repoRoot: string, target: Target, sha: string): void {
  const facts = observeTrackedCheckout(target.checkout, process.env);
  if (!commit.test(sha) || facts.primaryRoot !== repoRoot || facts.checkoutRoot !== target.checkout || !facts.branch || facts.branch === "detached HEAD" || facts.branch !== target.branch
    || realpathSync(target.checkout) !== target.checkout || git(target.checkout, ["rev-parse", "--verify", "HEAD^{commit}"]).toString().trimEnd() !== sha) reject("wrong-target");
  if (git(target.checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]).length) reject("dirty-target");
}
export function assertImplementStartTarget(repoRoot: string, target: Target): void { assertHead(repoRoot, target, target.startSha); }

export interface ImplementHandback {
  parent: string; child: string; request: string; phase: string; baseSha: string; endSha: string;
  checks: { name: string; sha: string; result: "passed" | "failed" | "not-run" }[];
  residual: string[];
  /** Producer-reported local reference only; inspection does not open it. */
  reportRef?: string;
}
// An unavailable observation is not an empty diff or a clean checkout. Keep
// independent observations, even if (for example) the candidate no longer exists.
function observed<T>(read: () => T): T | null {
  try { return read(); } catch { return null; }
}
/** Forward the attributable report alongside evidence, not an acceptance verdict.
 * The diff is from the assigned start to the reported end, not to today's HEAD. */
export function inspectImplementHandback(repoRoot: string, target: Target, receipt: ImplementReceipt, allowedPaths: readonly string[], requiredChecks: readonly string[], report: ImplementHandback) {
  if (report.parent !== receipt.parent || report.child !== receipt.child || report.request !== receipt.request || report.phase !== receipt.phase) reject("handback-identity-mismatch");
  const checkout = observed(() => observeTrackedCheckout(target.checkout, process.env));
  const sameCheckout = checkout?.primaryRoot === repoRoot && checkout.checkoutRoot === target.checkout && observed(() => realpathSync(target.checkout)) === target.checkout;
  const observedHead = sameCheckout ? observed(() => git(target.checkout, ["rev-parse", "--verify", "HEAD^{commit}"]).toString().trimEnd()) : null;
  const dirty = sameCheckout ? observed(() => git(target.checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]).length > 0) : null;
  const range = sameCheckout && commit.test(target.startSha) && commit.test(report.endSha);
  const mergeBase = range ? observed(() => git(target.checkout, ["merge-base", target.startSha, report.endSha]).toString().trimEnd()) : null;
  const changedPaths = range ? observed(() => {
    const raw = git(target.checkout, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--name-only", "-z", target.startSha, report.endSha, "--"]);
    const paths = raw.toString("utf8").split("\0");
    return paths.pop() === "" && Buffer.from(raw.toString("utf8")).equals(raw) ? paths : null;
  }) : null;
  const missingChecks = requiredChecks.filter(name => !report.checks.some(c => c.name === name));
  const staleChecks = report.checks.filter(c => c.sha !== report.endSha).map(c => c.name);
  const allChecksReportedPassed = commit.test(report.endSha) && requiredChecks.length > 0 && requiredChecks.length === report.checks.length && !missingChecks.length
    && !staleChecks.length && report.checks.every(c => c.result === "passed");
  return { ...report, assignedBase: target.startSha, assignedBranch: target.branch, observedBranch: sameCheckout ? checkout.branch ?? null : null,
    observedHead, dirty, candidateDescendsFromAssignedBase: mergeBase === null ? null : mergeBase === target.startSha, changedPaths,
    outsideAssignment: changedPaths?.filter(p => !allowedPaths.includes(p)) ?? null, missingChecks, staleChecks, allChecksReportedPassed };
}
