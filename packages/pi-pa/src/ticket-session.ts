import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { getDeployPaths, queryReadonlyDeploymentStatus, queryReadonlyDeploymentEvents, readProcessFingerprint, processIsWithinFingerprintLineage,
  resolveRepoExecutionPath, isCanonicalTicketId, parseModeCapabilityBinding, modeCapabilitySessionMatches, modeCapabilityRouteMatches,
  hasModeResources, modeCapabilityActor, creationDigest, isRogueOneTeam, reportFail, ticketAdminFail,
  type OrdinaryReferenceAuthorizer, type ReportAttachmentCaller, type TicketAdminCaller } from "@pa-platform/pa-core";
import { DOCUMENT_SESSION_VERSIONS } from "./document-session.js";
import { readPiProcessIdentity } from "./process-identity.js";

export interface PiTicketContext { cwd: string; mode?: string; sessionManager?: { getSessionId(): string; getCwd?(): string } }
export interface PiTicketSessionDependencies {
  status: typeof queryReadonlyDeploymentStatus; events: typeof queryReadonlyDeploymentEvents;
  fingerprint: typeof readProcessFingerprint; inLineage: typeof processIsWithinFingerprintLineage; anchor: typeof readPiProcessIdentity;
  physical: typeof realpathSync; repository: typeof resolveRepoExecutionPath; cwd(): string; pid: number;
}
/** Load-time selection only, so Pi can apply its own startup tool settings.
 * A matching route does not authenticate a session or authorize any action. */
export function ordinaryPiReportDeployment(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const id = env.PA_DEPLOYMENT_ID;
  if (!id || !/^d-[a-f0-9]{6}$/.test(id) || env.PA_PI_EXECUTION_MODE !== "foreground") return;
  try {
    const status = queryReadonlyDeploymentStatus(id, true);
    if (!status || status.status !== "running" || status.runtime !== "pi" || status.team !== env.PA_TEAM || status.mode !== env.PA_MODE) return;
    const starts = queryReadonlyDeploymentEvents(id, true).filter(event => event.event === "started"), start = starts[0];
    if (starts.length === 1 && start?.runtime === "pi" && start.binary === "ppa" && start.team === status.team && start.mode === status.mode
      && ordinaryForeground(start, status, env)) return id;
  } catch { /* Missing/unreadable native selection cannot advertise the tool. */ }
}

type Start = ReturnType<PiTicketSessionDependencies["events"]>[number];
type Status = NonNullable<ReturnType<PiTicketSessionDependencies["status"]>>;
function unselectedForeground(start: Start, status: Status, env: NodeJS.ProcessEnv): boolean {
  return env.PA_PI_EXECUTION_MODE === "foreground" && start.mode_capability_binding === undefined && status.mode_capability_binding === undefined
    && !DOCUMENT_SESSION_VERSIONS.some(version => start.note === version);
}
function ordinaryForeground(start: Start, status: Status, env: NodeJS.ProcessEnv): boolean {
  return unselectedForeground(start, status, env) && !isRogueOneTeam(status.team) && !start.rogue_one && !status.rogue_one;
}

/** Registry PID, immutable launch, private incarnation anchor and real lineage
 * must agree. Environment strings alone (even copied from a live launch) fail.
 * This proof does not grant any source or workflow execution rights. */
function authenticatePiTicketSession(context: PiTicketContext, env: NodeJS.ProcessEnv, overrides: Partial<PiTicketSessionDependencies>) {
  const deny = (): never => ticketAdminFail("TICKET_ADMIN_SESSION");
  try {
    const d: PiTicketSessionDependencies = { status: queryReadonlyDeploymentStatus, events: queryReadonlyDeploymentEvents, fingerprint: readProcessFingerprint,
      inLineage: processIsWithinFingerprintLineage, anchor: readPiProcessIdentity, physical: realpathSync, repository: resolveRepoExecutionPath,
      cwd: () => process.cwd(), pid: process.pid, ...overrides };
    if (!context || !["tui", "rpc", "json", "print"].includes(context.mode ?? "")
      || !["foreground", "background"].includes(env.PA_PI_EXECUTION_MODE ?? "") || !/^d-[a-f0-9]{6}$/.test(env.PA_DEPLOYMENT_ID ?? "")) return deny();
    const deploymentId = env.PA_DEPLOYMENT_ID!, status = d.status(deploymentId, true), events = d.events(deploymentId, true);
    const starts = events.filter(e => e.event === "started"), start = starts[0];
    if (starts.length !== 1 || !start || !status || status.status !== "running" || status.runtime !== "pi" || start.runtime !== "pi" || start.binary !== "ppa"
      || !status.pid || !status.repo_root || !status.worktree_root || !status.repo || !status.mode
      || start.team !== status.team || start.mode !== status.mode || start.repo_root !== status.repo_root
      || start.worktree_root !== status.worktree_root || start.repo !== status.repo || start.mode_capability_binding !== status.mode_capability_binding
      || env.PA_TEAM !== status.team || env.PA_MODE !== status.mode || env.PA_REPO !== status.repo || env.PA_WORKTREE_ROOT !== status.worktree_root
      || env.PA_REPO_ROOT !== undefined && env.PA_REPO_ROOT !== status.repo_root || (env.PA_TICKET_ID || null) !== (start.ticket_id || null)) return deny();
    const directory = getDeployPaths(deploymentId).deployDir;
    if (env.PA_DEPLOYMENT_DIR !== directory || d.physical(directory) !== directory || context.cwd !== status.repo || d.cwd() !== status.repo
      || context.sessionManager?.getCwd && context.sessionManager.getCwd() !== context.cwd
      || d.physical(status.repo) !== status.repo || d.physical(status.repo_root) !== status.repo_root || d.physical(status.worktree_root) !== status.worktree_root) return deny();
    const repo = d.repository(undefined, context.cwd, { allowLinkedWorktreeCwd: true }), sessionId = context.sessionManager?.getSessionId();
    if (repo.repoRoot !== status.repo_root || repo.worktreeRoot !== status.worktree_root || repo.repositoryCwd !== status.repo
      || !sessionId || sessionId.length > 256 || /[\u0000-\u001f\u007f]/.test(sessionId) || env.PI_SESSION_ID !== undefined && env.PI_SESSION_ID !== sessionId) return deny();
    let associationActor = `${status.team}/${status.mode}`;
    if (start.mode_capability_binding !== undefined) {
      if (Buffer.byteLength(start.mode_capability_binding) > 65536) return deny();
      const selected = parseModeCapabilityBinding(JSON.parse(start.mode_capability_binding));
      if (JSON.stringify(selected) !== start.mode_capability_binding || !modeCapabilitySessionMatches(selected, start.note)
        || !modeCapabilityRouteMatches(selected, status.team, status.mode) || hasModeResources(selected) && selected.repoKey !== repo.repoKey) return deny();
      associationActor = modeCapabilityActor(selected);
    }
    // Launch/env association is immutable. Only genuine registry association
    // edges explain a different CURRENT ticket; the requested target is unrelated.
    let ticket = start.ticket_id || null;
    if (ticket !== null && !isCanonicalTicketId(ticket)) return deny();
    const edges = events.filter(e => e.event === "ticket-associated");
    if (edges.length > 256) return deny();
    for (const edge of edges) {
      if ((edge.previous_ticket_id || null) !== ticket || edge.actor !== associationActor || edge.ticket_id && !isCanonicalTicketId(edge.ticket_id)) return deny();
      ticket = edge.ticket_id || null;
    }
    if (ticket !== (status.ticket_id || null)) return deny();
    const owner = d.fingerprint(status.pid), current = d.fingerprint(d.pid);
    if (!owner || !current || !isDeepStrictEqual(owner, d.anchor(deploymentId, directory)) || !d.inLineage(d.pid, owner)) return deny();
    return { deploymentId, directory, status, mode: status.mode, start, owner, current, sessionId, ticket, repo, edges, associationActor };
  } catch { return deny(); }
}

function privateReleaseRoute(start: Start, status: Status, env: NodeJS.ProcessEnv): boolean {
  return process.platform === "linux" && env.PA_PI_EXECUTION_MODE === "foreground" && env.PA_ROGUE_ONE === "1"
    && status.status === "running" && start.runtime === "pi" && status.runtime === "pi" && start.binary === "ppa" && status.binary === "ppa"
    && start.team === "rogue-one" && status.team === start.team && env.PA_TEAM === start.team
    && start.mode === "rogue-one" && status.mode === start.mode && env.PA_MODE === start.mode
    && start.rogue_one === true && status.rogue_one === true && start.invocation_channel === "cli" && status.invocation_channel === "cli"
    && start.mode_capability_binding === undefined && status.mode_capability_binding === undefined
    && !DOCUMENT_SESSION_VERSIONS.some(version => start.note === version)
    && !status.builder_authority && !status.parent_deployment_id && !status.ticket_slot_id && !status.repository_permit;
}

/** Registration is a route selection, never a grant. No registry creation. */
export function privateReleaseDeployment(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const id = env.PA_DEPLOYMENT_ID;
  if (!id || !/^d-[a-f0-9]{6}$/.test(id) || env.PA_TEAM !== "rogue-one" || env.PA_PI_EXECUTION_MODE !== "foreground") return;
  try {
    const status = queryReadonlyDeploymentStatus(id, true);
    const starts = queryReadonlyDeploymentEvents(id, true).filter(event => event.event === "started");
    if (starts.length === 1 && starts[0] && status && privateReleaseRoute(starts[0], status, env)) return id;
  } catch { /* Missing native selection must not advertise this writer. */ }
}

/** Same registry, process-incarnation and registered worktree proof as ticket
 * administration, but only the owning Rogue-One Pi TUI can use this writer. */
export function authenticatePiPrivateReleaseCaller(context: PiTicketContext, env: NodeJS.ProcessEnv = process.env) {
  const { deploymentId, directory, status, start, owner, current, sessionId, repo } = authenticatePiTicketSession(context, env, {});
  if (context.mode !== "tui" || !privateReleaseRoute(start, status, env) || !isDeepStrictEqual(current, owner)
    || (env.PA_REPO_KEY !== undefined && env.PA_REPO_KEY !== repo.repoKey)) return ticketAdminFail("TICKET_ADMIN_SESSION");
  return { deploymentId, directory, sessionSha256: creationDigest({ start, owner, sessionId, repo, startedAt: status.started_at }) };
}

/** Generic administration is unchanged: no document-profile or report gate. */
export function authenticatePiTicketCaller(context: PiTicketContext, env: NodeJS.ProcessEnv = process.env, overrides: Partial<PiTicketSessionDependencies> = {}): TicketAdminCaller {
  const { deploymentId, status, mode, start, owner, current, sessionId, ticket, repo } = authenticatePiTicketSession(context, env, overrides);
  return { deploymentId, repoKey: repo.repoKey, team: status.team, mode,
    identitySha256: creationDigest({ start, owner, current, sessionId, ticket, repo, startedAt: status.started_at }) };
}

/** Existing exact target checks live with the ticket owner. This adapter proves
 * only the current session's own producer; no target association or caller-
 * supplied grant can establish custody of a different deployment's artifact. */
export function authorizePiOrdinaryReference(context: PiTicketContext, scope: Parameters<OrdinaryReferenceAuthorizer>[0], env = process.env): ReturnType<OrdinaryReferenceAuthorizer> {
  const { deploymentId, start, status, mode, owner, current, sessionId, ticket, repo, edges } = authenticatePiTicketSession(context, env, {});
  if (context.mode !== "tui" || !unselectedForeground(start, status, env) || scope.artifact.producer !== deploymentId) return undefined;
  return { deploymentId, producer: deploymentId, actor: `${status.team}/${mode}`,
    identitySha256: creationDigest({ start, owner, current, sessionId, ticket, repo, edges, startedAt: status.started_at }) };
}

/** Same native proof as ticket administration, narrowed to the ordinary TUI.
 * The session binding survives association changes; the effect identity does not. */
export function authenticatePiOrdinaryReportCaller(context: PiTicketContext, env: NodeJS.ProcessEnv = process.env, overrides: Partial<PiTicketSessionDependencies> = {}): { caller: ReportAttachmentCaller; sessionSha256: string } {
  let proof: ReturnType<typeof authenticatePiTicketSession>;
  try { proof = authenticatePiTicketSession(context, env, overrides); } catch { return reportFail("REPORT_DENIED"); }
  const { deploymentId, status, start, owner, current, sessionId, ticket, repo, edges, associationActor } = proof;
  // PPA foreground launches use the TUI; supervised/background launches use
  // JSON print mode. A foreground environment label alone is not enough.
  if (context.mode !== "tui" || !ordinaryForeground(start, status, env)) return reportFail("REPORT_DENIED");
  const sessionSha256 = creationDigest({ start, owner, current, sessionId, repo, startedAt: status.started_at });
  return { sessionSha256, caller: { deploymentId, project: repo.repoKey, ticket, actor: associationActor,
    identitySha256: creationDigest({ sessionSha256, ticket, edges }), canAdd: ticket !== null } };
}
