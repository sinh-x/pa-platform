// Delegate operation (PAP-406, DC-3): a running Builder Manager asks for a
// child Implement session. Print mode returns the launch command and starts
// nothing. On a tracked run, --headless prints the background form of the same
// `pa run` command, which the Manager runs itself; it returns at once.
import { BuilderSessionError } from "../deploy/builder-session.js";
import { trackedWorktreeTicket } from "../deploy/tracked-worktree.js";
import { runtimeBinaryName } from "../deploy/runtime-config.js";
import { TicketStore } from "../tickets/store.js";
import { TERMINAL_STATUSES, type Ticket } from "../tickets/types.js";
import type { RuntimeName, TrackedRuntimeName } from "../types.js";
import { noteBuilderManagerActivity, resolveBuilderManagerCaller, type BuilderManagerCallerDependencies } from "./builder-manager-caller.js";

export interface DelegateOptions extends BuilderManagerCallerDependencies {
  /** Child runtime; omitted means the team's configured runtime decides. */
  readonly runtime?: string;
  readonly headless?: boolean;
  readonly readTicket?: (id: string) => Pick<Ticket, "id" | "project" | "status" | "linkedBranches"> | undefined;
  readonly objective?: string;
  /** From the calling runtime's profile. Absent means not supported. */
  readonly headlessSupported?: (runtime: RuntimeName | undefined) => boolean;
}

export interface DelegateResult {
  readonly mode: "print";
  readonly command: string;
  readonly ticket: string;
  readonly repoKey: string;
  readonly runtime?: TrackedRuntimeName;
  readonly managerDeploymentId: string;
  readonly objective?: string;
  readonly message: string;
}

export function delegateCommand(ticket: string, repoKey: string, runtime?: RuntimeName): string {
  return `pa deploy builder --mode implement --ticket ${ticket} --repo ${repoKey}${runtime ? ` --runtime ${runtime}` : ""}`;
}

// Both shells allow escaped quotes and backslashes outside a single-quoted segment.
function shellArgument(text: string): string {
  return "'" + text.replace(/['\\]/g, char => "'\\" + char + "'") + "'";
}

export function delegateImplement(options: DelegateOptions = {}): DelegateResult {
  const caller = resolveBuilderManagerCaller("Delegate", options);
  if (options.runtime !== undefined && options.runtime !== "pi" && options.runtime !== "claudecode" && !(caller.tracked && options.runtime === "codex")) throw new BuilderSessionError("Delegate not run: the child runtime is not one PA can launch.", {
    condition: "Nothing was started", source: "Delegate operation, runtime option",
    reason: caller.tracked ? "the runtime must be pi, claudecode or codex" : "the runtime must be pi or claudecode",
    correction: (caller.tracked
      ? "Choose --runtime pi, --runtime claudecode or --runtime codex, or omit --runtime."
      : "Call delegate again with --runtime pi or --runtime claudecode, or without --runtime.") +
      " Impact: none. Actor: agent. New approval: not required. Prerequisite: none",
    resumeAction: "Call delegate again; it prints the launch command and starts nothing",
  });
  const runtime = options.runtime as TrackedRuntimeName | undefined ?? (caller.tracked ? caller.runtime : undefined);
  const objective = options.objective;
  if (objective !== undefined && (!caller.tracked || !objective.length || objective.length > 1024 || /\p{Cc}/u.test(objective))) {
    throw new BuilderSessionError("Delegate not run: the objective cannot be used for this child.", {
      condition: "No command was printed or child started", source: "Delegate objective option",
      reason: caller.tracked ? "the objective must be 1 to 1024 characters without control characters" : "only tracked Manager sessions accept a child objective",
      correction: "Omit --objective. Impact: none. Actor: agent. New approval: not required. Prerequisite: none",
      resumeAction: "Call delegate with the corrected options to print the command",
    });
  }
  if (caller.tracked && (!trackedWorktreeTicket.test(caller.ticket) || caller.ticket.length > 64 || /\p{Cc}/u.test(caller.repoRoot))) throw new BuilderSessionError("Delegate not run: the tracked child command cannot be printed.", {
    condition: "No child started", source: "Ticket worktree command arguments", reason: "the recorded ticket or checkout path is not suitable for a ticket worktree command",
    correction: "Inspect the Manager's recorded ticket and repository. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: Manager record",
    resumeAction: "Request the command only from a Manager with a suitable ticket and path",
  });
  if (runtime === "codex" || caller.runtime === "codex") {
    let current = false;
    try {
      const ticket = options.readTicket ? options.readTicket(caller.ticket) : new TicketStore(undefined, {}, false).get(caller.ticket);
      current = ticket?.id === caller.ticket && ticket.project === caller.repoKey && !TERMINAL_STATUSES.includes(ticket.status) &&
        (!ticket.linkedBranches.length || ticket.linkedBranches.some(link => link.repo === caller.repoKey));
    } catch { /* Unverified ticket. */ }
    if (!current) throw new BuilderSessionError("Delegate not run: the Manager ticket could not be verified.", {
      condition: "No command was printed or child started", source: "Manager ticket and repository check",
      reason: "PA needs a current ticket for this repository",
      correction: "Check the ticket and its branch links. Impact: read-only. Actor: operator. Approval: none. Prerequisite: ticket access",
      resumeAction: "Request the command again from the matching Manager",
    });
  }
  const background = caller.tracked && options.headless === true;
  const launch = caller.tracked ? `cd ${shellArgument(caller.repoRoot)} && pa run ${runtime === "claudecode" ? "claude" : runtime} --team builder --mode implement --ticket ${caller.ticket} --ticket-worktree${background ? " --headless" : ""}` : delegateCommand(caller.ticket, caller.repoKey, options.runtime as RuntimeName | undefined);
  const command = objective === undefined ? launch : `${launch} --objective ${shellArgument(objective)}`;
  if (options.headless && !caller.tracked && runtime !== "codex" && !(options.headlessSupported?.(runtime) ?? false)) throw new BuilderSessionError("Delegate not run: a headless child session is not supported on this runtime.", {
    condition: "No child session was started", source: "Delegate operation, headless option and the runtime capability profile",
    reason: `${runtime ? runtimeBinaryName(runtime) : "the child runtime"} declares delegate headless as unsupported, so a child Implement can only be started by the operator in a terminal`,
    correction: caller.tracked ? `Use delegate without --headless to print the tracked command (${launch}). Impact: none. Actor: agent. New approval: not required. Prerequisite: running Manager session` : `Ask the operator to run this in another terminal: ${command}. Impact: state-changing (starts one Implement session). Actor: operator. New approval: not required. Prerequisite: no other session is writing in the ${caller.ticket} checkout`,
    resumeAction: caller.tracked ? "Paste the printed command in another terminal to request the child session" : "Call delegate without --headless to get the same command; launch admission is checked when the operator runs it",
  });
  noteBuilderManagerActivity(caller, `Delegate: ${launch}`, "builder_delegate", { command: launch, ticket: caller.ticket, repo: caller.repoKey, ...(runtime ? { runtime } : {}) });
  return Object.freeze({ mode: "print" as const, command, ticket: caller.ticket, repoKey: caller.repoKey, ...(runtime ? { runtime } : {}), managerDeploymentId: caller.deploymentId,
    ...(objective !== undefined ? { objective } : {}), message: caller.tracked ? command : `Nothing was started. Ask the operator to run this command in another terminal to start the Implement session for ${caller.ticket}:\n  ${command}\nThe child works in the ticket checkout and holds its writer lease until it exits. Follow it with the registry (filter by ticket ${caller.ticket}) and the branch log.` });
}
