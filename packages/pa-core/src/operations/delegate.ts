// Delegate operation (PAP-406, DC-3): a running Builder Manager asks for a
// child Implement session. Print mode returns the launch command and starts
// nothing; headless is opt-in and only where the child runtime declares it.
import { BuilderSessionError } from "../deploy/builder-session.js";
import { runtimeBinaryName } from "../deploy/runtime-config.js";
import type { RuntimeName } from "../types.js";
import { noteBuilderManagerActivity, resolveBuilderManagerCaller, type BuilderManagerCallerDependencies } from "./builder-manager-caller.js";

export interface DelegateOptions extends BuilderManagerCallerDependencies {
  /** Child runtime; omitted means the team's configured runtime decides. */
  readonly runtime?: string;
  readonly headless?: boolean;
  /** From the calling runtime's profile. Absent means not supported. */
  readonly headlessSupported?: (runtime: RuntimeName | undefined) => boolean;
}

export interface DelegateResult {
  readonly mode: "print";
  readonly command: string;
  readonly ticket: string;
  readonly repoKey: string;
  readonly runtime?: RuntimeName;
  readonly managerDeploymentId: string;
  readonly message: string;
}

export function delegateCommand(ticket: string, repoKey: string, runtime?: RuntimeName): string {
  return `pa deploy builder --mode implement --ticket ${ticket} --repo ${repoKey}${runtime ? ` --runtime ${runtime}` : ""}`;
}

export function delegateImplement(options: DelegateOptions = {}): DelegateResult {
  const caller = resolveBuilderManagerCaller("Delegate", options);
  if (options.runtime !== undefined && options.runtime !== "pi" && options.runtime !== "claudecode") throw new BuilderSessionError("Delegate not run: the child runtime is not one PA can launch.", {
    condition: "Nothing was started", source: "Delegate operation, runtime option",
    reason: "the runtime must be pi or claudecode",
    correction: "Call delegate again with --runtime pi or --runtime claudecode, or without --runtime. Impact: none. Actor: agent. New approval: not required. Prerequisite: none",
    resumeAction: "Call delegate again; it prints the launch command and starts nothing",
  });
  const runtime = options.runtime as RuntimeName | undefined;
  const command = delegateCommand(caller.ticket, caller.repoKey, runtime);
  if (options.headless && !(options.headlessSupported?.(runtime) ?? false)) throw new BuilderSessionError("Delegate not run: a headless child session is not supported on this runtime.", {
    condition: "No child session was started", source: "Delegate operation, headless option and the runtime capability profile",
    reason: `${runtime ? runtimeBinaryName(runtime) : "the child runtime"} declares delegate headless as unsupported, so a child Implement can only be started by the operator in a terminal`,
    correction: `Ask the operator to run this in another terminal: ${command}. Impact: state-changing (starts one Implement session). Actor: operator. New approval: not required. Prerequisite: no other session is writing in the ${caller.ticket} checkout`,
    resumeAction: "Call delegate without --headless to get the same command; launch admission is checked when the operator runs it",
  });
  noteBuilderManagerActivity(caller, `Delegate: ${command}`, "builder_delegate", { command, ticket: caller.ticket, repo: caller.repoKey, ...(runtime ? { runtime } : {}) });
  return Object.freeze({ mode: "print" as const, command, ticket: caller.ticket, repoKey: caller.repoKey, ...(runtime ? { runtime } : {}), managerDeploymentId: caller.deploymentId,
    message: `Nothing was started. Ask the operator to run this command in another terminal to start the Implement session for ${caller.ticket}:\n  ${command}\nThe child works in the ticket checkout and holds its writer lease until it exits. Follow it with the registry (filter by ticket ${caller.ticket}) and the branch log.` });
}
