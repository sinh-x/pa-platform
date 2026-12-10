import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getTicketsDir } from "../paths.js";
import { resolveRepoExecutionPath } from "../repos.js";
import { queryDeploymentStatus } from "../registry/index.js";
import { loadTeamConfig } from "../teams/index.js";
import { requireTicketLinkedBranch } from "../tickets/git-validation.js";
import { TicketStore } from "../tickets/store.js";
import type { DeployRequest } from "./control.js";
import type { TicketWorktreeSelectionEvidence } from "./plan.js";
import { captureRepositoryGitSnapshot, classifyRepositoryAccess, inspectRepositoryMutationBorrower, inspectRepositoryMutationLease,
  readProcessFingerprint, repositoryMutationBorrowerPath, repositoryMutationLeasePath, type ProcessFingerprint } from "./repository-admission.js";
import { TreehouseClient } from "./treehouse.js";

export const TICKET_WORKTREE_SELECTION_FILE = "ticket-worktree-selection.json";

export interface TicketWorktreeSelectionDependencies {
  readonly treehouse?: TreehouseClient;
  readonly getProcessFingerprint?: (pid: number) => ProcessFingerprint | undefined;
  readonly queryParentDeploymentStatus?: typeof queryDeploymentStatus;
}

/** Read-only selection and a closure that re-reads all authoritative sources.
 * No ticket refresh, force recovery, capacity claim, or builder borrowing occurs.
 */
export function selectTicketWorktree(
  request: DeployRequest,
  mode: string,
  cwd = process.cwd(),
  dependencies: TicketWorktreeSelectionDependencies = {},
  expectedTeam?: string,
  authenticateResume?: (id: string, evidence: TicketWorktreeSelectionEvidence) => void,
): { readonly evidence: TicketWorktreeSelectionEvidence; readonly reread: () => void } {
  const treehouse = dependencies.treehouse ?? new TreehouseClient();
  const read = (): { team: string; evidence: TicketWorktreeSelectionEvidence; holders: readonly (string | undefined)[] } => {
    const resolvedTeam = loadTeamConfig(request.team).name;
    // Bind admission to the immutable plan's resolved identity, not its filename
    // selector. The closure also detects same-access identity drift on rereads.
    if (expectedTeam !== undefined && resolvedTeam !== expectedTeam) {
      throw new Error("resolved team identity changed from the immutable planning config");
    }
    if (!request.ticket || !/^[A-Z]+-\d+$/.test(request.ticket)
      || resolvedTeam === "builder" || classifyRepositoryAccess(resolvedTeam, mode) === "exclusive-builder"
      || (request.invocationChannel !== undefined && request.invocationChannel !== "cli")) {
      throw new Error("selection requires an exact ticket and a non-builder CLI request");
    }
    const canonical = resolveRepoExecutionPath(request.repo, cwd);
    const ticket = new TicketStore().get(request.ticket);
    if (!ticket || ticket.id !== request.ticket || ticket.project !== canonical.repoKey) throw new Error("the exact durable ticket is missing or mismatched for the registered repository");
    // TicketStore intentionally normalizes legacy sha/state for builder flows.
    // Selection must not mistake that compatibility view for an explicit full
    // materialized record, or conceal a conflicting legacy sha.
    const raw: unknown = JSON.parse(readFileSync(resolve(getTicketsDir(), `${request.ticket}.json`), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("ticket record is malformed");
    const branches = (raw as Record<string, unknown>)["linkedBranches"];
    const matches = Array.isArray(branches) ? branches.filter((value: unknown): value is Record<string, unknown> =>
      Boolean(value && typeof value === "object" && !Array.isArray(value) && (value as Record<string, unknown>)["repo"] === canonical.repoKey)) : [];
    const record = matches[0];
    if (matches.length !== 1 || !record || record["state"] !== "materialized"
      || typeof record["baseSha"] !== "string" || !/^[0-9a-f]{40}$/.test(record["baseSha"])
      || typeof record["headSha"] !== "string" || !/^[0-9a-f]{40}$/.test(record["headSha"])
      || (record["sha"] !== undefined && record["sha"] !== record["headSha"])) {
      throw new Error("selection requires exactly one explicit materialized ticket link with full lowercase baseSha/headSha and no conflicting legacy sha");
    }
    const linked = requireTicketLinkedBranch(ticket, canonical.repoKey);
    if ((raw as Record<string, unknown>)["id"] !== ticket.id || (raw as Record<string, unknown>)["project"] !== ticket.project
      || record["branch"] !== linked.branch || record["baseSha"] !== linked.baseSha || record["headSha"] !== linked.headSha) {
      throw new Error("durable ticket identity or branch tuple changed during selection");
    }
    if (linked.state !== "materialized" || !/^[0-9a-f]{40}$/.test(linked.baseSha ?? "") || !/^[0-9a-f]{40}$/.test(linked.headSha ?? "")) {
      throw new Error("selection requires one materialized ticket link with full lowercase baseSha and headSha; planned or legacy-incomplete evidence is ineligible");
    }
    const lease = treehouse.selectExisting(canonical.repoRoot, canonical.repoKey, request.ticket);
    // Reuse the resolver's forward/reverse .git, commondir and membership checks.
    const selected = resolveRepoExecutionPath(undefined, lease.path, { allowLinkedWorktreeCwd: true });
    if (selected.repoKey !== canonical.repoKey || selected.repoRoot !== canonical.repoRoot
      || selected.worktreeKind !== "linked" || selected.worktreeRoot !== lease.path
      || selected.repositoryCwd !== lease.path || selected.gitCommonDir !== canonical.gitCommonDir
      || dirname(selected.gitDir) !== resolve(canonical.gitCommonDir, "worktrees")) {
      throw new Error("selected lease path is not the exact physical registered linked worktree of the canonical repository");
    }
    for (const field of ["gitdir", "commondir"]) {
      const metadata = lstatSync(resolve(selected.gitDir, field));
      if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("linked Git registration metadata is not an exact physical file");
    }
    const registered = execFileSync("git", ["worktree", "list", "--porcelain", "-z"], {
      cwd: canonical.repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_DIR: canonical.gitDir, GIT_COMMON_DIR: canonical.gitCommonDir, GIT_WORK_TREE: canonical.repoRoot },
    }).split("\0").filter((field) => field === `worktree ${lease.path}`);
    if (registered.length !== 1) throw new Error("selected checkout does not have exactly one canonical Git worktree registration");
    const snapshot = captureRepositoryGitSnapshot(lease.path, (args, gitCwd) => execFileSync("git", [...args], {
      cwd: gitCwd, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_DIR: selected.gitDir, GIT_COMMON_DIR: selected.gitCommonDir, GIT_WORK_TREE: lease.path },
    }), { repositoryGitDir: selected.gitDir, repositoryGitCommonDir: selected.gitCommonDir });
    if (snapshot.branch !== linked.branch || snapshot.head !== linked.headSha) {
      throw new Error("selected Git branch/HEAD does not equal the materialized ticket record; selection never refreshes ticket evidence");
    }
    const evidence = Object.freeze({
      repoKey: canonical.repoKey, repoRoot: canonical.repoRoot, ticket: request.ticket,
      worktreeRoot: lease.path, gitDir: selected.gitDir, gitCommonDir: selected.gitCommonDir,
      leaseId: lease.leaseId, leaseHolder: lease.leaseHolder,
      branch: linked.branch, baseSha: linked.baseSha!, headSha: linked.headSha!,
    });
    if (request.resume) {
      if (!authenticateResume) throw new Error("this adapter cannot resume a selected worktree");
      authenticateResume(request.resume, evidence);
    }
    return { team: resolvedTeam, evidence, holders: inspectTicketWorktreeBuilders(evidence, resolvedTeam, mode, dependencies) };
  };
  const initial = read();
  return Object.freeze({ evidence: initial.evidence, reread: () => {
    const current = read();
    if (JSON.stringify(current) !== JSON.stringify(initial)) {
      throw new Error("canonical repository, ticket, lease, physical Git identity or builder evidence changed after selection");
    }
  } });
}

function inspectTicketWorktreeBuilders(
  evidence: TicketWorktreeSelectionEvidence,
  team: string,
  mode: string,
  dependencies: TicketWorktreeSelectionDependencies,
): readonly (string | undefined)[] {
  const inspectionDependencies = {
    getProcessFingerprint: dependencies.getProcessFingerprint ?? readProcessFingerprint,
    worktreeRoot: evidence.worktreeRoot, repositoryGitDir: evidence.gitDir,
  };
  // lstat distinguishes true absence from dangling/aliased authority entries.
  // This selection-only check never repairs evidence or changes builder recovery.
  const evidencePresent = (path: string): boolean => {
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new Error("builder evidence metadata is unreadable");
    }
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o444) === 0 || stat.size > 16_384) {
      throw new Error("builder evidence entry is not a readable bounded physical file");
    }
    // Prove readability before the compatibility inspectors (which can mask IO failure).
    readFileSync(path);
    return true;
  };
  const ownerPresence = (["orchestrator", "implement"] as const).map((slot) => evidencePresent(repositoryMutationLeasePath(evidence.worktreeRoot, slot)));
  const borrowerPresence = evidencePresent(repositoryMutationBorrowerPath(evidence.worktreeRoot));
  const owners = (["orchestrator", "implement"] as const).map((slot) =>
    inspectRepositoryMutationLease(evidence.repoRoot, { ...inspectionDependencies, slot }));
  const borrower = inspectRepositoryMutationBorrower(evidence.repoRoot, inspectionDependencies);
  const query = dependencies.queryParentDeploymentStatus ?? queryDeploymentStatus;
  const matchesRegistry = (id: string, holderMode: string, runtime: string): boolean => {
    const status = query(id);
    return status?.deploy_id === id && status.status === "running" && status.team === "builder" && status.mode === holderMode && status.runtime === runtime
      && status.repo_root === evidence.repoRoot && status.worktree_root === evidence.worktreeRoot
      && status.repo === evidence.worktreeRoot && status.ticket_id === evidence.ticket;
  };
  for (const [index, owner] of owners.entries()) {
    if (owner.state === "absent") {
      if (ownerPresence[index]) throw new Error("builder owner evidence disappeared or became unreadable during inspection");
      continue;
    }
    const lease = owner.lease;
    if (owner.state !== "live" || !lease || lease.team !== "builder"
      || lease.canonicalRepoKey !== evidence.repoKey || lease.canonicalRepoRoot !== evidence.repoRoot
      || lease.worktreeRoot !== evidence.worktreeRoot || lease.slot !== (["orchestrator", "implement"] as const)[index]
      || (lease.repositoryGitDir !== undefined && lease.repositoryGitDir !== evidence.gitDir)
      || (lease.repositoryGitCommonDir !== undefined && lease.repositoryGitCommonDir !== evidence.gitCommonDir)
      || lease.ticket !== evidence.ticket || !matchesRegistry(lease.deploymentId, lease.mode, lease.runtime)) {
      throw new Error("builder owner evidence is stale, malformed, context-conflicting or not registry-running");
    }
  }
  const liveOwners = owners.filter((owner) => owner.state === "live");
  if (liveOwners.length > 1) throw new Error("ambiguous builder owners occupy the selected checkout");
  if (borrower.state === "absent" && borrowerPresence) throw new Error("builder borrower evidence disappeared or became unreadable during inspection");
  if (borrower.state !== "absent") {
    const child = borrower.borrower;
    const parent = owners[0]!.lease;
    if (borrower.state !== "live" || !child || child.finalizationState || child.finalizedAt
      || child.canonicalRepoKey !== evidence.repoKey || child.canonicalRepoRoot !== evidence.repoRoot
      || child.worktreeRoot !== evidence.worktreeRoot || child.ticket !== evidence.ticket || child.branch !== evidence.branch
      || child.deploymentId === child.parentDeploymentId
      || !matchesRegistry(child.deploymentId, "implement", child.runtime) || owners[1]!.state !== "absent"
      || (parent && (child.parentDeploymentId !== parent.deploymentId
        || child.parentProcessFingerprint.pid !== parent.processFingerprint.pid
        || child.parentProcessFingerprint.startTimeTicks !== parent.processFingerprint.startTimeTicks
        || child.parentProcessFingerprint.bootId !== parent.processFingerprint.bootId))) {
      throw new Error("builder borrower evidence is stale, malformed, context-conflicting or ambiguous");
    }
  }
  if ((liveOwners.length > 0 || borrower.state === "live") && classifyRepositoryAccess(team, mode) !== "read-only") {
    throw new Error("non-locking access cannot coexist with a process-verified live builder owner or borrower on the selected checkout");
  }
  // Identities stay inside the reread closure; no protected tokens are projected.
  return Object.freeze([...owners.map((owner) => owner.evidenceIdentity), borrower.evidenceIdentity]);
}
