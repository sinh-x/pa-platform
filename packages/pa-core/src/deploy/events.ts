import { appendRegistryEvent, getDeploymentEvents } from "../registry/index.js";
import { nowUtc } from "../time.js";
import type { Rating, RuntimeName } from "../types.js";
import { assertSupportedRuntime } from "./runtime-config.js";
import type { DeploymentInvocationChannel } from "./rogue-one.js";
import type { DeploymentCorrelationEvidence } from "./correlation.js";

export const TERMINAL_FALLBACK_SUMMARY = "Deployment ended without an agent completion marker. PPA recorded a partial outcome.";

/** Selection-only launches project branch evidence only; never builder bindings. */
export type DeploymentCorrelationOpts = DeploymentCorrelationEvidence;

export interface StartDeploymentOpts extends DeploymentCorrelationOpts {
  ticketWorktreeSelection?: string;
  modeCapabilityBinding?: string;
  deploymentId: string;
  team: string;
  primer?: string;
  logFile?: string;
  agents?: string[];
  models?: Record<string, string>;
  ticketId?: string;
  objective?: string;
  provider?: string;
  repo?: string;
  repoRoot?: string;
  worktreeRoot?: string;
  repositorySlot?: "orchestrator" | "implement";
  mode?: string;
  runtime?: RuntimeName;
  binary?: string;
  resumedFromDeploymentId?: string;
  effectiveTimeoutSeconds?: number;
  authorityTimeoutSeconds?: number;
  /** Trusted launcher clock used to anchor a recorded finite interval. */
  startedAt?: string;
  rogueOne?: boolean;
  invocationChannel?: DeploymentInvocationChannel;
  /** Native launch correlation/audit locator only, never an authority flag. */
  note?: string;
}

/**
 * Emit a "started" registry event for a deployment.
 */
export function emitStartedEvent(opts: StartDeploymentOpts): void {
  if (opts.runtime !== undefined) assertSupportedRuntime(opts.runtime);
  recordStart(opts);
}

/** Track-only entry. Managed emission still validates the managed runtime set. */
export function emitTrackedStart(opts: Omit<StartDeploymentOpts, "runtime"> & { runtime: RuntimeName | "codex" | "agy" }): void {
  if (opts.runtime !== "codex" && opts.runtime !== "agy") assertSupportedRuntime(opts.runtime);
  recordStart(opts);
}

function recordStart(opts: Omit<StartDeploymentOpts, "runtime"> & { runtime?: RuntimeName | "codex" | "agy" }): void {
  appendRegistryEvent({
    deployment_id: opts.deploymentId,
    team: opts.team,
    event: "started",
    ticket_worktree_selection: opts.ticketWorktreeSelection,
    mode_capability_binding: opts.modeCapabilityBinding,
    timestamp: opts.startedAt ?? nowUtc(),
    primer: opts.primer,
    log_file: opts.logFile,
    agents: opts.agents,
    models: opts.models,
    ticket_id: opts.ticketId,
    objective: opts.objective,
    provider: opts.provider,
    repo: opts.repo,
    repo_root: opts.repoRoot,
    worktree_root: opts.worktreeRoot,
    repository_slot: opts.repositorySlot,
    ...correlationEventFields(opts),
    mode: opts.mode,
    runtime: opts.runtime,
    binary: opts.binary,
    resumed_from_deployment_id: opts.resumedFromDeploymentId,
    effective_timeout_seconds: opts.effectiveTimeoutSeconds,
    authority_timeout_seconds: opts.authorityTimeoutSeconds,
    rogue_one: opts.rogueOne,
    invocation_channel: opts.invocationChannel,
    note: opts.note,
  });
}

export interface PidEventOpts {
  deploymentId: string;
  team: string;
  pid: number;
  piTaskLaunchDigest?: string;
}

/**
 * Emit a "pid" registry event recording the process ID.
 */
export function emitPidEvent(opts: PidEventOpts): void {
  appendRegistryEvent({
    deployment_id: opts.deploymentId,
    team: opts.team,
    event: "pid",
    timestamp: nowUtc(),
    pid: opts.pid,
    ...(opts.piTaskLaunchDigest && /^[a-f0-9]{64}$/.test(opts.piTaskLaunchDigest)
      ? { note: "pi-task-display/v1:" + opts.piTaskLaunchDigest } : {}),
  });
}

export interface CompletedEventOpts extends DeploymentCorrelationOpts {
  deploymentId: string;
  team: string;
  status?: "success" | "partial" | "failed";
  summary?: string;
  logFile?: string;
  rating?: Rating;
  exitCode?: number;
  fallback?: boolean;
}

/**
 * Emit a "completed" registry event for a deployment.
 */
export function emitCompletedEvent(opts: CompletedEventOpts): void {
  appendRegistryEvent({
    deployment_id: opts.deploymentId,
    team: opts.team,
    event: "completed",
    timestamp: nowUtc(),
    status: opts.status,
    summary: opts.summary,
    log_file: opts.logFile,
    rating: opts.rating,
    exit_code: opts.exitCode,
    fallback: opts.fallback,
    ...correlationEventFields(opts),
  });
}

export interface CrashedEventOpts extends DeploymentCorrelationOpts {
  deploymentId: string;
  team: string;
  error?: string;
  exitCode?: number;
}

/**
 * Emit a "crashed" registry event for a deployment.
 */
export function emitCrashedEvent(opts: CrashedEventOpts): void {
  appendRegistryEvent({
    deployment_id: opts.deploymentId,
    team: opts.team,
    event: "crashed",
    timestamp: nowUtc(),
    error: opts.error,
    exit_code: opts.exitCode,
    ...correlationEventFields(opts),
  });
}

export function correlationEventFields(opts: DeploymentCorrelationOpts): Pick<import("../types.js").RegistryEvent,
  "parent_deployment_id" | "builder_authority" | "treehouse_path" | "treehouse_lease_id" | "treehouse_lease_holder" |
  "branch_state" | "branch_base_sha" | "branch_head_sha" | "ticket_slot_id" | "repository_permit" | "review_checkout"
> {
  return {
    ...(opts.reviewCheckout ? { review_checkout: opts.reviewCheckout } : {}),
    parent_deployment_id: opts.parentDeploymentId,
    builder_authority: opts.builderAuthority,
    treehouse_path: opts.treehousePath,
    treehouse_lease_id: opts.treehouseLeaseId,
    treehouse_lease_holder: opts.treehouseLeaseHolder,
    branch_state: opts.branchState,
    branch_base_sha: opts.branchBaseSha,
    branch_head_sha: opts.branchHeadSha,
    ticket_slot_id: opts.ticketSlotId,
    repository_permit: opts.repositoryPermit,
  };
}

export interface AmendedEventOpts {
  deploymentId: string;
  team: string;
  note?: string;
  status?: "success" | "partial" | "failed";
  summary?: string;
}

/**
 * Emit an "amended" registry event for post-completion updates.
 */
export function emitAmendedEvent(opts: AmendedEventOpts): void {
  appendRegistryEvent({
    deployment_id: opts.deploymentId,
    team: opts.team,
    event: "amended",
    timestamp: nowUtc(),
    note: opts.note,
    status: opts.status,
    summary: opts.summary,
  });
}

export interface EnsureTerminalRegistryMarkerOpts {
  deploymentId: string;
  team: string;
  summary?: string;
}

export interface EnsureTerminalRegistryMarkerResult {
  wroteFallback: boolean;
}

/**
 * Ensures a terminal marker exists. If no completed/crashed event is present,
 * appends a fallback completed event with status=partial.
 */
export function ensureTerminalRegistryMarker(opts: EnsureTerminalRegistryMarkerOpts): EnsureTerminalRegistryMarkerResult {
  const events = getDeploymentEvents(opts.deploymentId);
  const hasTerminalEvent = events.some((event) => event.event === "completed" || event.event === "crashed");
  if (hasTerminalEvent) return { wroteFallback: false };
  emitCompletedEvent({
    deploymentId: opts.deploymentId,
    team: opts.team,
    status: "partial",
    summary: opts.summary ?? TERMINAL_FALLBACK_SUMMARY,
    fallback: true,
  });
  return { wroteFallback: true };
}
