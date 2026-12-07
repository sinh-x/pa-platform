import type { RegistryEvent } from "../types.js";
import { queryReadonlyDeploymentEvents } from "../registry/index.js";
import { ADVISORY_RUNTIME_VERSION } from "./service.js";

/** Native start dispatch only, never a model argument or ambient mode flag.
 * Unmarked/ambiguous/retained starts cannot inherit the new semantics. */
export function advisoryStartFromEvents(events: readonly RegistryEvent[]): RegistryEvent | null {
  const starts = events.filter(event => event.event === "started");
  const start = starts[0];
  if (starts.length !== 1 || !start || start.note !== ADVISORY_RUNTIME_VERSION || start.resumed_from_deployment_id || start.parent_deployment_id || start.rogue_one
    || !["pi", "opencode"].includes(start.runtime ?? "") || start.binary !== (start.runtime === "pi" ? "ppa" : "opa")
    || !start.repo || !start.repo_root || !start.worktree_root || start.repo !== start.worktree_root) return null;
  return start;
}
export interface OrganizerStartSubject {
  readonly runId: string;
  readonly decisionId: string;
  readonly subjectSha256: string;
}

export function organizerStartSubject(note: string | undefined): OrganizerStartSubject | null {
  const match = /^organizer\/v1:([a-z][a-z0-9.-]{0,127}):([a-z][a-z0-9.-]{0,127}):([a-f0-9]{64})$/.exec(note ?? "");
  return match && match[0] === note ? Object.freeze({ runId: match[1]!, decisionId: match[2]!, subjectSha256: match[3]! }) : null;
}

/** An immutable, exact native launcher correlation. Not emitted by existing
 * direct Builder or advisory starts; not itself the protected approval. */
export function readOrganizerStart(deploymentId: string): RegistryEvent | null {
  if (!/^d-[0-9a-f]{6}$/.test(deploymentId)) return null;
  try {
    const starts = queryReadonlyDeploymentEvents(deploymentId).filter(event => event.event === "started");
    const start = starts[0];
    return starts.length === 1 && start && organizerStartSubject(start.note) && start.team === "builder" && start.mode === "orchestrator"
      && start.runtime === "pi" && start.binary === "ppa" && start.builder_authority === "orchestrator" && !start.rogue_one && !start.fallback
      && !start.resumed_from_deployment_id && !start.parent_deployment_id && start.repo_root && start.worktree_root
      && start.repo === start.worktree_root && start.repo_root !== start.worktree_root && start.treehouse_path === start.worktree_root
      && start.branch_state === "materialized" && start.ticket_id ? start : null;
  } catch { return null; }
}

export function readAdvisoryStart(deploymentId: string): RegistryEvent | null {
  if (!/^d-[0-9a-f]{6}$/.test(deploymentId)) return null;
  try { return advisoryStartFromEvents(queryReadonlyDeploymentEvents(deploymentId)); }
  catch { return null; } // unreadable/ambiguous is never evidence for an upgrade
}
