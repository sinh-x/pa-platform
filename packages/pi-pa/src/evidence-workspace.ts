import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  observeWorkspaceConfig, isExactWorkspacePath, WorkspaceConfigError, observeEvidenceWorkspaceGit,
  observeWorkspaceDirectories, observeAbsoluteWorkspaceDirectories, observeLegacyWorkspaceMarker, WorkspaceDirectoryError,
  assertLocalFileSource, checkSourceContent, loadSensitivePatterns,
  getConfigDir, getDataDir, getPlatformHomeDir, getTeamsDir, getSkillsDir,
  getAgentTeamsDir, getDeploymentsDir, getTicketsDir, getBulletinsDir, getTrashDir,
  getSessionsDir, getSignalDir, getQueueDir, getRegistryDbPath, getRepoHealthDbPath, getRepoHealthDir,
  isCanonicalTicketId, getBranchPattern, validateBranchNameForTicket, readReviewEvidenceFile,
  parseReviewEvidenceJson, type RepoEntry, type TicketWorktreeSelectionEvidence,
} from "@pa-platform/pa-core";
import { TreehouseClient } from "./treehouse.js";

export type WorkspaceFailure = WorkspaceConfigError["reason"] | WorkspaceDirectoryError["reason"] | "checkout" | "ticket-worktree" | "changed";
export type WorkspaceCheck = { status: "verified" | "unassigned" } | { status: "refused"; reason: WorkspaceFailure };
const sha = /^[a-f0-9]{40}$/;
class WorkspaceLookupError extends Error {
  constructor(readonly reason: WorkspaceFailure) { super(reason); }
}
const refuse = (reason: WorkspaceFailure): never => { throw new WorkspaceLookupError(reason); };
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function protectedLocations(): string[] {
  const dbs = [getRegistryDbPath(), getRepoHealthDbPath()];
  return [getConfigDir(), getDataDir(), getPlatformHomeDir(), getTeamsDir(), getSkillsDir(), getAgentTeamsDir(),
    getDeploymentsDir(), getTicketsDir(), getBulletinsDir(), getTrashDir(), getSessionsDir(), getSignalDir(), getQueueDir(), getRepoHealthDir(),
    resolve(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent")),
    ...dbs.flatMap(path => [path, `${path}-wal`, `${path}-shm`, `${path}-journal`])];
}

/** Git registry membership never authorizes a linked checkout by itself. */
function observeCheckout(cwd: string, effective: Record<string, RepoEntry>) {
  try {
    if (!isExactWorkspacePath(cwd) || realpathSync(cwd) !== cwd) return refuse("checkout");
    const all = Object.entries(effective).sort(([a], [b]) => a.localeCompare(b));
    if (all.length > 128) return refuse("checkout");
    const protectedPaths: string[] = [];
    const candidates = all.flatMap(([repoKey, entry]) => {
      const root = entry.path;
      if (!isExactWorkspacePath(root)) return refuse("checkout");
      protectedPaths.push(root);
      try { lstatSync(root); } catch (error) { if (absent(error)) return []; throw error; }
      const canonical = observeEvidenceWorkspaceGit(root);
      if (canonical.registrations.length > 128) return refuse("checkout");
      protectedPaths.push(canonical.git.gitDir, canonical.git.gitCommonDir, ...canonical.registrations);
      return canonical.registrations.includes(cwd) ? [{ repoKey, entry, canonical }] : [];
    });
    if (candidates.length !== 1) return refuse("checkout");
    const { repoKey, entry, canonical } = candidates[0]!;
    const repoRoot = canonical.git.worktreeRoot;
    const requesting = repoRoot === cwd ? canonical : observeEvidenceWorkspaceGit(cwd, canonical);
    protectedPaths.push(requesting.git.gitDir, requesting.git.gitCommonDir);
    return { repoKey, entry, repoRoot, canonical, requesting, protectedPaths };
  } catch { return refuse("checkout"); }
}

function observeTicketWorktree(ticket: string | undefined, checkout: ReturnType<typeof observeCheckout>, treehouse: Pick<TreehouseClient, "selectExisting">) {
  try {
    const { repoKey, repoRoot, requesting, entry } = checkout;
    if (!isCanonicalTicketId(ticket)) return refuse("ticket-worktree");
    // Read the existing explicit branch tuple, not compatibility normalization
    // (which can fill legacy state/head) or a TicketStore initialization path.
    const ticketBytes = readReviewEvidenceFile(join(getTicketsDir(), `${ticket}.json`), 1024 * 1024, "workspace ticket evidence");
    const data = parseReviewEvidenceJson(ticketBytes, "workspace ticket evidence");
    if (!record(data) || data.id !== ticket || data.project !== repoKey || !Array.isArray(data.linkedBranches)) return refuse("ticket-worktree");
    const links = data.linkedBranches.filter((row): row is Record<string, unknown> => record(row) && row.repo === repoKey);
    const link = links[0];
    if (links.length !== 1 || !link || link.state !== "materialized" || typeof link.branch !== "string" ||
      !validateBranchNameForTicket(link.branch, ticket, getBranchPattern(entry)) ||
      typeof link.baseSha !== "string" || !sha.test(link.baseSha) || typeof link.headSha !== "string" || !sha.test(link.headSha) ||
      (link.sha !== undefined && link.sha !== link.headSha) || requesting.branch !== link.branch || requesting.head !== link.headSha) return refuse("ticket-worktree");
    const lease = treehouse.selectExisting(repoRoot, repoKey, ticket);
    if (lease.path !== requesting.git.worktreeRoot) return refuse("ticket-worktree");
    const selection: TicketWorktreeSelectionEvidence = { repoKey, repoRoot, ticket, worktreeRoot: lease.path, gitDir: requesting.git.gitDir,
      gitCommonDir: requesting.git.gitCommonDir, leaseId: lease.leaseId, leaseHolder: lease.leaseHolder, branch: link.branch,
      baseSha: link.baseSha, headSha: link.headSha };
    return { selection, lease, ticketDigest: createHash("sha256").update(ticketBytes).digest("hex") };
  } catch { return refuse("ticket-worktree"); }
}

interface LookupRequest { cwd: string; ticket?: string; expectedSelection?: TicketWorktreeSelectionEvidence }
interface LookupDependencies { config: typeof observeWorkspaceConfig; treehouse: Pick<TreehouseClient, "selectExisting"> }

/** Internal private observation. Generic outputs may call only checkEvidenceWorkspace. */
export function verifyEvidenceWorkspace(request: LookupRequest, dependencies: Partial<LookupDependencies> = {}):
  { status: "verified"; path: string; repoKey: string; stamp: string } | { status: "unassigned" } | { status: "refused"; reason: WorkspaceFailure } {
  try {
    const readConfig = dependencies.config ?? observeWorkspaceConfig;
    const treehouse = dependencies.treehouse ?? new TreehouseClient();
    const observe = () => {
      const config = readConfig();
      const checkout = observeCheckout(request.cwd, config.effective);
      const linked = checkout.requesting.git.kind === "linked";
      const ticket = linked ? observeTicketWorktree(request.ticket, checkout, treehouse) : undefined;
      if ((!linked && request.ticket) || request.expectedSelection && (!ticket ||
        Object.keys(ticket.selection).some(field => ticket.selection[field as keyof TicketWorktreeSelectionEvidence] !== request.expectedSelection?.[field as keyof TicketWorktreeSelectionEvidence]))) return refuse("ticket-worktree");
      const assignment = config.assignments.get(checkout.repoKey);
      if (!assignment) return undefined;
      if (assignment.repoRoot !== checkout.repoRoot) return refuse("registry-mismatch");
      if (!config.workspaces.has(assignment.id)) return refuse("configuration");
      const legacy = [observeLegacyWorkspaceMarker(checkout.repoRoot), ...(linked ? [observeLegacyWorkspaceMarker(request.cwd)] : [])];
      if (!config.root) return refuse("root-missing");
      const directory = observeWorkspaceDirectories(config.root, config.workspaces, [...checkout.protectedPaths, ...protectedLocations()]);
      const path = directory.found.get(assignment.id)?.path;
      if (!path) return refuse("configuration");
      return { path, repoKey: checkout.repoKey, stamp: createHash("sha256").update(JSON.stringify([
        config.stamp, checkout.canonical, checkout.requesting, ticket, legacy, directory.stamp,
      ])).digest("hex") };
    };
    const first = observe();
    if (!first) return { status: "unassigned" };
    if (first.stamp !== observe()?.stamp) return refuse("changed");
    return { status: "verified", ...first };
  } catch (error) {
    if (error instanceof WorkspaceConfigError || error instanceof WorkspaceDirectoryError || error instanceof WorkspaceLookupError)
      return { status: "refused", reason: error.reason };
    return { status: "refused", reason: "checkout" };
  }
}

/** Scope assembled by the authenticated native Pi session owner, not tool input. */
export interface NativeWorkspaceScope {
  readonly repoKey: string;
  readonly repoRoot: string;
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly configStamp: string;
  readonly selection?: TicketWorktreeSelectionEvidence;
}

/** Separate from the locator/legacy route: no project-local marker observation,
 * no root inference, no fallback. This result remains private to its caller. */
export function verifyNativeEvidenceWorkspace(scope: NativeWorkspaceScope, dependencies: Partial<LookupDependencies> = {}):
  { path: string; stamp: string } | undefined {
  try {
    const readConfig = dependencies.config ?? observeWorkspaceConfig;
    const treehouse = dependencies.treehouse ?? new TreehouseClient();
    const observe = () => {
      const config = readConfig();
      if (config.stamp !== scope.configStamp) return;
      const assignment = config.assignments.get(scope.repoKey);
      if (assignment?.repoRoot !== scope.repoRoot || !config.absoluteWorkspaces.has(assignment.id)) return;
      const checkout = observeCheckout(scope.worktreeRoot, config.effective);
      const git = checkout.requesting.git;
      if (checkout.repoKey !== scope.repoKey || checkout.repoRoot !== scope.repoRoot || git.worktreeRoot !== scope.worktreeRoot ||
          git.gitDir !== scope.gitDir || git.gitCommonDir !== scope.gitCommonDir) return;
      const linked = git.kind === "linked", expected = scope.selection;
      if (linked !== Boolean(expected)) return;
      const ticket = expected && observeTicketWorktree(expected.ticket, checkout, treehouse);
      if (ticket && !Object.keys(ticket.selection).every(key => {
        const field = key as keyof TicketWorktreeSelectionEvidence;
        return ticket.selection[field] === expected?.[field];
      })) return;
      const excluded = [...checkout.protectedPaths, ...protectedLocations()];
      const directories = observeAbsoluteWorkspaceDirectories(config.absoluteWorkspaces, excluded,
        config.root ? { root: config.root, definitions: config.workspaces } : undefined);
      const path = directories.found.get(assignment.id)?.path;
      if (!path) return;
      const patterns = loadSensitivePatterns();
      assertLocalFileSource(path, patterns);
      const checked = checkSourceContent({ source: { kind: "local-tool-output", tool: "pa_evidence_workspace" }, content: JSON.stringify({ status: "available", path }) }, patterns);
      if (checked.disposition !== "allow") return;
      const stamp = createHash("sha256").update(JSON.stringify([
        config.stamp, checkout.canonical, checkout.requesting, ticket, directories.stamp,
      ])).digest("hex");
      return { path, stamp };
    };
    const first = observe();
    return first && observe()?.stamp === first.stamp ? first : undefined;
  } catch { return undefined; }
}

export function checkEvidenceWorkspace(request: LookupRequest): WorkspaceCheck {
  const result = verifyEvidenceWorkspace(request);
  return result.status === "refused" ? result : { status: result.status };
}
