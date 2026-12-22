import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { assertSupportedGitMetadataRead, LOCAL_GIT_CONTROL_FLAGS } from "../deploy/local-git-effects.js";
import type { TicketWorktreeSelectionEvidence } from "../deploy/plan.js";
import { withVacantPreparationWorktree } from "../deploy/repository-admission.js";
import { withPreparedTicketCapacity } from "../deploy/ticket-concurrency.js";
import { TreehouseClient } from "../deploy/treehouse.js";
import { withWorktreeReleaseRegistryFence, WorktreeReleaseRegistryError } from "../registry/index.js";
import { resolveRepoExecutionPath } from "../repos.js";
import { requireTicketLinkedBranch } from "../tickets/git-validation.js";
import { TicketStore } from "../tickets/store.js";

export type WorktreeReturnBlocker = "busy" | "changed" | "dirty" | "unmerged" | "unproven" | "approval" | "prior-attempt";
export type WorktreeReturnResult = { outcome: "retained"; reason: WorktreeReturnBlocker }
  | { outcome: "released" | "unknown"; operation: string };

class Blocked extends Error {
  constructor(readonly reason: WorktreeReturnBlocker) { super(reason); }
}
const reason = (error: unknown): WorktreeReturnBlocker => error instanceof Blocked ? error.reason
  : error instanceof WorktreeReleaseRegistryError ? error.causeCode : "unproven";
const auditAuthor = "ppa-ticket-worktree-return";
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const token = (value: string) => /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);

/** Exact, printable identities only; do not present arbitrary subprocess text. */
export function worktreeReturnDisplayable(s: TicketWorktreeSelectionEvidence): boolean {
  return token(s.repoKey) && /^[A-Z]+-\d{1,18}$/.test(s.ticket) && token(s.leaseId) && token(s.leaseHolder)
    && /^[a-f0-9]{40}$/.test(s.headSha) && /^[a-f0-9]{40}$/.test(s.baseSha)
    && [s.repoRoot, s.worktreeRoot, s.branch].every(value => value.length > 0 && value.length <= 640 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value));
}

function git(args: readonly string[], cwd: string): Buffer {
  return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", ...LOCAL_GIT_CONTROL_FLAGS, "-c", "core.untrackedCache=false", ...args],
    { cwd, timeout: 10_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

function inspectGit(s: TicketWorktreeSelectionEvidence, develop: string): void {
  const head = git(["rev-parse", "--verify", "HEAD"], s.worktreeRoot).toString("utf8").trim();
  const branch = git(["symbolic-ref", "--quiet", "HEAD"], s.worktreeRoot).toString("utf8").trim();
  if (head !== s.headSha || branch !== `refs/heads/${s.branch}`) throw new Blocked("changed");
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_START", "index.lock", "HEAD.lock"]) {
    try { lstatSync(join(s.gitDir, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    throw new Blocked("dirty");
  }
  assertSupportedGitMetadataRead(s.worktreeRoot, git);
  // Skip-worktree and assume-unchanged flags hide changes from status. Gitlinks
  // can hide ignored data in nested checkouts. Neither is admitted to reset.
  const index = git(["ls-files", "-v", "--stage", "-z"], s.worktreeRoot);
  for (let start = 0; start < index.length;) {
    const end = index.indexOf(0, start);
    if (end < 0 || !/^H (?:100644|100755|120000) [0-9a-f]{40} 0\t/.test(index.subarray(start, end).toString("ascii"))) throw new Blocked("unproven");
    start = end + 1;
  }
  if (git(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"], s.worktreeRoot).length) throw new Blocked("dirty");
  if (develop === s.branch) throw new Blocked("unmerged");
  const base = git(["rev-parse", "--verify", "--end-of-options", `refs/heads/${develop}^{commit}`], s.repoRoot).toString("utf8").trim();
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Blocked("unproven");
  try { git(["merge-base", "--is-ancestor", head, base], s.repoRoot); }
  catch (error) { if ((error as { status?: unknown }).status === 1) throw new Blocked("unmerged"); throw error; }
}

/** Single PAP-245-compatible effect owner for the managed PPA scope. Selection
 * does not gain builder authority. Capacity fences pre-start builder work;
 * worktree mutex/retained custody fence review and existing mutation owners;
 * registry START (even without PID) fences ordinary PPA starts. Outside these
 * owners, manual users are not serialized by PA; observed processes still veto.
 * No async call (in particular no wait for consent) runs inside these locks. */
export function prepareTicketWorktreeReturn(deploymentId: string, s: TicketWorktreeSelectionEvidence, treehouse = new TreehouseClient()) {
  const lease = { path: s.worktreeRoot, leaseId: s.leaseId, leaseHolder: s.leaseHolder };
  const leaseDigest = sha(JSON.stringify([s.repoKey, s.repoRoot, s.worktreeRoot, s.leaseId, s.leaseHolder]));
  const marker = `ppa-worktree-return/v1 ${leaseDigest} `;
  const operation = `${deploymentId}/${leaseDigest.slice(0, 16)}`;
  let answered = false;
  let submitted = false;
  const store = new TicketStore(undefined, {}, false);
  const check = () => {
    const canonical = resolveRepoExecutionPath(s.repoKey, s.repoRoot);
    const physical = resolveRepoExecutionPath(undefined, s.worktreeRoot, { allowLinkedWorktreeCwd: true });
    if (canonical.repoRoot !== s.repoRoot || canonical.gitCommonDir !== s.gitCommonDir
      || physical.worktreeKind !== "linked" || physical.worktreeRoot !== s.worktreeRoot || physical.repoKey !== s.repoKey
      || physical.repoRoot !== s.repoRoot || physical.gitDir !== s.gitDir || physical.gitCommonDir !== s.gitCommonDir) throw new Blocked("changed");
    const ticket = store.get(s.ticket);
    if (!ticket || ticket.id !== s.ticket || ticket.project !== s.repoKey) throw new Blocked("changed");
    const branch = requireTicketLinkedBranch(ticket, s.repoKey);
    if (branch.state !== "materialized" || branch.branch !== s.branch || branch.baseSha !== s.baseSha || branch.headSha !== s.headSha) throw new Blocked("changed");
    inspectGit(s, canonical.repo.developBranch ?? "develop");
    const target = treehouse.inspectReturnTarget(s.repoRoot, lease);
    if (target !== "matches") throw new Blocked(target);
    return ticket;
  };
  const guarded = <T>(run: () => T): T => {
    if (!/^d-[a-f0-9]{6}$/.test(deploymentId) || !worktreeReturnDisplayable(s)
      || Object.keys(process.env).some(key => /^GIT_(?:DIR$|COMMON_DIR$|WORK_TREE$|INDEX_FILE$|OBJECT_DIRECTORY$|ALTERNATE_OBJECT_DIRECTORIES$|NAMESPACE$|CONFIG|REPLACE_REF_BASE$)/.test(key))) throw new Blocked("unproven");
    return withPreparedTicketCapacity({ canonicalRepoKey: s.repoKey, canonicalRepoRoot: s.repoRoot }, capacity => {
      if (capacity.inventory().some(row => row.ticket === s.ticket || ("worktreeRoot" in row && row.worktreeRoot === s.worktreeRoot))) throw new Blocked("busy");
      return withVacantPreparationWorktree(s.repoRoot, s.worktreeRoot, capacity, () => store.withWorkflowTransaction(() =>
        withWorktreeReleaseRegistryFence(deploymentId, s, run)));
    });
  };
  const assertUnattempted = (ticket: ReturnType<typeof check>) => {
    if (ticket.comments.some(comment => comment.content.startsWith(marker) || comment.content.startsWith(`pa-worktree-return/v2 ${leaseDigest} `))) throw new Blocked("prior-attempt");
  };
  return {
    inspect(): WorktreeReturnBlocker | undefined {
      try { return guarded(() => { assertUnattempted(check()); return undefined; }); }
      catch (error) { return reason(error); }
    },
    /** Only the launcher calls this, directly after authenticated fresh Yes. */
    returnAfterConsent(): WorktreeReturnResult {
      if (answered) return { outcome: "retained", reason: "prior-attempt" };
      answered = true;
      try {
        return guarded(() => {
          assertUnattempted(check());
          try {
            store.comment(s.ticket, auditAuthor, `${marker}${operation}\nForeground operator confirmed conditional return for ${JSON.stringify(s)}.`);
          } catch { throw new Blocked("approval"); }
          check();
          submitted = true;
          const outcome = treehouse.requestConditionalReturn(s.repoRoot, lease);
          if (outcome === "refused") {
            submitted = false;
            return { outcome: "retained", reason: "changed" };
          }
          return { outcome, operation };
        });
      } catch (error) { return submitted ? { outcome: "unknown", operation } : { outcome: "retained", reason: reason(error) }; }
    },
  };
}
