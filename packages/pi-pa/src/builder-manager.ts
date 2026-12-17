import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  captureRepositoryGitSnapshot, formatBoundedFiveFieldDiagnostic, getDeployPaths, getTicketsDir,
  operatorTerminal, parseReviewEvidenceJson, processIsWithinFingerprintLineage, queryReadonlyDeploymentEvents,
  queryReadonlyDeploymentStatus, readProcessFingerprint, readRecordedRuntimeSession, readReviewEvidenceFile,
  resolveRepoExecutionPath, workflowDigest, type DeployRequest, type ExecutionPlan, type Ticket,
} from "@pa-platform/pa-core";
import { BuilderManagerOwner, ManagerOwnerError, sampleManagerActor, type ManagerActor, type ManagerState, type ManagerTicket } from "./builder-manager-owner.js";
import { readPiProcessIdentity } from "./process-identity.js";
import { resolveSelectedPiLaunch } from "./selected-pi-launch.js";

export const BUILDER_MANAGER_START = "builder-manager/v1";
export const BUILDER_MANAGER_TOOL_NAMES = Object.freeze(["pa_builder_manager", "pa_bulletin", "question", "todo", "pa_ticket", "pa_ticket_report", "read", "write", "edit", "bash", "pa_registry", "pa_status", "pa_template"] as const);
export const selectsBuilderManager = (team?: string, mode?: string) => team?.toLowerCase() === "builder" && mode?.toLowerCase() === "manager";
const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
export function managerDiagnostic(reason: ManagerState | "changed" | "launch" = "unknown"): string {
  const why = reason === "live-contention" ? "Another Manager owns coordination for this ticket and is still running"
    : reason === "changed" ? "The Manager generation changed after this launch observed it"
    : reason === "launch" ? "This request did not verify an operator foreground launch in the exact registered canonical develop checkout and project ticket"
    : "The original Manager or its protected record could not be verified; unknown evidence does not prove that it stopped";
  return "Builder Manager coordination was not admitted.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "This request cannot coordinate the ticket or admit a phase", source: "Selected Pi launcher and native Manager ownership check",
    reason: why,
    correction: "Inspect the original Manager status with the runtime owner. Impact: read-only. Actor: operator. New approval: not required for inspection. Prerequisite: keep the original checkout and records",
    resumeAction: "Request admission only when the registered launch context matches and native status proves the ticket unbound or the original owner stopped. Admission is checked again; worker custody is separate",
  });
}
export function protectedPiUnavailable(route: "manager" | "delegate" | "phase"): string {
  const headline = route === "manager" ? "Builder Manager did not start."
    : route === "delegate" ? "Delegated Builder phase not started. No new writer hold was created."
    : "Builder phase worker did not start.";
  return headline + "\n" + formatBoundedFiveFieldDiagnostic({
    condition: "Protected Builder Manager launch and phase delegation are unavailable on system Pi",
    source: "Native Pi launch check",
    reason: "System Pi cannot provide the private host proof required to start the Manager or its worker",
    correction: "Ask the runtime maintainer about support for this route. Impact: none. Actor: operator. New approval: not required to ask. Prerequisite: preserve any original attempt and checkout",
    resumeAction: "Inspect any original attempt first. Retry only when the runtime supports this protected route. Admission is checked again",
  });
}

const launchError = () => new Error(managerDiagnostic("launch"));
const ownershipError = (error: unknown) => new Error(managerDiagnostic(error instanceof ManagerOwnerError ? error.state : "unknown"));

/** A new protected deployment starts private; never chmod or adopt an old directory. */
export function createManagerDeployDir(deploymentId: string): string {
  if (!/^d-[a-f0-9]{6}$/.test(deploymentId)) throw launchError();
  const directory = getDeployPaths(deploymentId).deployDir, parent = dirname(directory);
  const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const anchor = `/proc/self/fd/${fd}`;
    if (realpathSync(anchor) !== parent) throw launchError();
    mkdirSync(join(anchor, basename(directory)), { mode: 0o700 });
    fsyncSync(fd);
    return directory;
  } finally { closeSync(fd); }
}

/** Normalize only the authoritative physical registered checkout, never a path
 * supplied by a tool caller. No ticket status/assignee here: missing document
 * prerequisites must not prevent status and coordination planning. */
export function managerTicket(repo: string | undefined, ticket: string | undefined, cwd = process.cwd()): ManagerTicket {
  if (!ticket || !/^[A-Z][A-Z0-9]*-[0-9]{1,12}$/.test(ticket)) throw launchError();
  const root = resolveRepoExecutionPath(repo, cwd);
  if (root.worktreeKind !== "primary" || root.worktreeRoot !== root.repoRoot) throw launchError();
  readManagerTicket({ repoKey: root.repoKey, ticket });
  return { repoKey: root.repoKey, repoRoot: root.repoRoot, gitCommonDir: root.gitCommonDir, ticket };
}

export function readManagerTicket(key: Pick<ManagerTicket, "repoKey" | "ticket">): Ticket {
  if (!/^[A-Z][A-Z0-9]*-[0-9]{1,12}$/.test(key.ticket)) throw launchError();
  const bytes = readReviewEvidenceFile(join(getTicketsDir(), `${key.ticket}.json`), 1_048_576, "Manager ticket");
  const row = parseReviewEvidenceJson(bytes, "Manager ticket", 1_048_576) as Ticket | null;
  if (!row || row.id !== key.ticket || row.project !== key.repoKey) throw launchError();
  return row;
}

function verifyCanonical(plan: Pick<ExecutionPlan, "repoKey" | "repoRoot" | "repositoryGitCommonDir" | "ticket">): ManagerTicket {
  const key = managerTicket(undefined, plan.ticket);
  const root = resolveRepoExecutionPath(undefined, process.cwd());
  if (process.cwd() !== key.repoRoot || key.repoRoot !== plan.repoRoot || key.repoKey !== plan.repoKey || key.gitCommonDir !== plan.repositoryGitCommonDir
    || captureRepositoryGitSnapshot(key.repoRoot).branch !== (root.repo.developBranch ?? "develop")) throw launchError();
  return key;
}

export function prepareBuilderManagerLaunch(request: DeployRequest, supportedAdapter: boolean) {
  // The selected host and genuine operator terminal are not replaceable by a
  // caller-provided mode/env or by an injected test adapter.
  const missingHost = Symbol("missing-host");
  try {
    if (!supportedAdapter || request.team !== "builder" || (request.mode !== undefined && request.mode !== "manager")
      || request.background || request.resume || request.force || request.ticketWorktree
      || (request.invocationChannel ?? "cli") !== "cli") throw launchError();
    if (!resolveSelectedPiLaunch()) throw missingHost;
    operatorTerminal().assertAvailable();
    const selected = managerTicket(request.repo, request.ticket);
    verifyCanonical({ ...selected, repositoryGitCommonDir: selected.gitCommonDir });
    const owner = new BuilderManagerOwner(selected);
    return { key: selected, owner, expected: request.dryRun ? null : owner.expected() };
  } catch (err) {
    if (err === missingHost) throw new Error(protectedPiUnavailable("manager"));
    throw err instanceof ManagerOwnerError ? ownershipError(err) : launchError();
  }
}

type ManagerLaunch = ReturnType<typeof prepareBuilderManagerLaunch>;
function registryMatches(key: ManagerTicket, actor: ManagerActor) {
  const { deploymentId } = actor;
  const starts = queryReadonlyDeploymentEvents(deploymentId).filter(event => event.event === "started"), start = starts[0];
  const status = queryReadonlyDeploymentStatus(deploymentId);
  const directory = getDeployPaths(deploymentId).deployDir;
  if (starts.length !== 1 || start?.note !== BUILDER_MANAGER_START || !status || status.status !== "running" || status.pid !== actor.process.pid
    || [start, status].some(row => row.team !== "builder" || row.mode !== "manager" || row.runtime !== "pi" || row.binary !== "ppa" || row.invocation_channel !== "cli"
      || row.rogue_one || row.fallback || row.parent_deployment_id || row.resumed_from_deployment_id || row.builder_authority || row.treehouse_path
      || row.ticket_id !== key.ticket || row.repo_root !== key.repoRoot || row.worktree_root !== key.repoRoot || row.repo !== key.repoRoot)
    || readRecordedRuntimeSession(deploymentId, "session-id-pi.txt") !== actor.sessionId
    || hash(readPiProcessIdentity(deploymentId, directory)) !== hash(actor.process)) throw launchError();
}
export function bindBuilderManagerChild(launch: ManagerLaunch, plan: ExecutionPlan, deploymentId: string, sessionId: string, pid: number): () => boolean {
  try {
    const actor = sampleManagerActor(deploymentId, sessionId, pid);
    const launcher = readProcessFingerprint(process.pid);
    const receipt = launch.owner.acquire(actor, launch.expected, () => {
      operatorTerminal().assertAvailable();
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (!launcher || actor.process.pid === launcher.pid || !processIsWithinFingerprintLineage(pid, launcher)
        || stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "T" || hash(verifyCanonical(plan)) !== hash(launch.key)) throw launchError();
      registryMatches(launch.key, actor);
    });
    if (!receipt.current) throw new ManagerOwnerError("changed");
    return () => launch.owner.release(actor, receipt.generation);
  } catch (err) { throw ownershipError(err); }
}

export interface ManagerCaller { readonly key: ManagerTicket; readonly owner: BuilderManagerOwner; readonly actor: ManagerActor; readonly generation: string }
/** Runs in the selected Pi child. Environment is correlation only: the native
 * owner record, kernel birth, exact runtime session and registry start must agree. */
export function authenticateManagerCaller(context: unknown): ManagerCaller {
  const env = process.env, deploymentId = env.PA_DEPLOYMENT_ID;
  const caller = context as { cwd?: string; mode?: string; sessionManager?: { getSessionId?: () => string } } | null;
  const session = caller?.sessionManager?.getSessionId?.();
  if (!deploymentId || !/^d-[a-f0-9]{6}$/.test(deploymentId) || !session || caller?.cwd !== process.cwd() || caller.mode !== "tui"
    || env.PA_DEPLOYMENT_DIR !== getDeployPaths(deploymentId).deployDir || env.PA_TEAM !== "builder" || env.PA_MODE !== "manager"
    || env.PA_PI_EXECUTION_MODE !== "foreground" || env.PA_ROGUE_ONE === "1") throw launchError();
  const key = managerTicket(undefined, env.PA_TICKET_ID);
  verifyCanonical({ ...key, repositoryGitCommonDir: key.gitCommonDir });
  if (env.PA_REPO !== key.repoRoot || env.PA_WORKTREE_ROOT !== key.repoRoot || env.PA_REPO_ROOT !== key.repoRoot || env.PA_REPO_KEY !== key.repoKey) throw launchError();
  const actor = sampleManagerActor(deploymentId, session, process.pid);
  registryMatches(key, actor);
  const owner = new BuilderManagerOwner(key);
  return { key, actor, owner, generation: owner.currentGeneration(actor) };
}