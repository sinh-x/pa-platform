// Who is calling a Builder Manager operation (PAP-406). The answer comes from
// PA_DEPLOYMENT_ID and the registry row for that deployment, never from arguments.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { appendActivityEvent, createActivityEvent } from "../activity/index.js";
import { BuilderSessionError } from "../deploy/builder-session.js";
import { getDeployPaths } from "../deploy/paths.js";
import { observeTrackedCheckout } from "../deploy/tracked-checkout.js";
import { getDeploymentEvents, queryDeploymentStatus } from "../registry/index.js";
import { listRepos } from "../repos.js";
import type { DeploymentStatus, RuntimeName, TrackedRuntimeName } from "../types.js";

export interface BuilderManagerCaller {
  readonly deploymentId: string;
  readonly deploymentDirectory: string;
  readonly activityLogPath: string;
  readonly ticket: string;
  readonly repoKey: string;
  readonly repoRoot: string;
  readonly runtime: TrackedRuntimeName;
  readonly tracked?: true;
  /** Runtime process of the Manager session, from its registry record. */
  readonly pid?: number;
}

export interface BuilderManagerCallerDependencies {
  readonly environment?: NodeJS.ProcessEnv;
  readonly events?: typeof getDeploymentEvents;
  readonly status?: (deploymentId: string) => DeploymentStatus | null;
}

function physical(path: string): string { try { return realpathSync(path); } catch { return path; } }

export function resolveBuilderManagerCaller(operation: "Delegate", dependencies?: BuilderManagerCallerDependencies): BuilderManagerCaller;
export function resolveBuilderManagerCaller(operation: string, dependencies?: BuilderManagerCallerDependencies): BuilderManagerCaller & { runtime: RuntimeName };
export function resolveBuilderManagerCaller(operation: string, dependencies: BuilderManagerCallerDependencies = {}): BuilderManagerCaller {
  const environment = dependencies.environment ?? process.env;
  const refuse = (reason: string): BuilderSessionError => new BuilderSessionError(`${operation} not run: it works only inside a running Builder Manager session with a ticket.`, {
    condition: "Nothing was started, claimed or changed", source: "Builder Manager caller check (PA_DEPLOYMENT_ID and the deployment registry)",
    reason,
    correction: "Run this from inside a Builder Manager session. Impact: none. Actor: operator or agent. New approval: not required. Prerequisite: the Manager was started with pa deploy builder --mode manager --ticket <ID>" + (operation === "Delegate" ? " or pa run <pi|claude|codex> --team builder --mode manager --ticket <ID>" : ""),
    resumeAction: "Call the operation again from that session; the caller is checked again",
  });
  const deploymentId = environment["PA_DEPLOYMENT_ID"];
  if (!deploymentId || !/^d-[a-f0-9]{6}$/.test(deploymentId)) throw refuse("this shell is not inside a PA deployment");
  let status: DeploymentStatus | null;
  try { status = (dependencies.status ?? queryDeploymentStatus)(deploymentId); }
  catch { throw refuse(`the registry record of deployment ${deploymentId} could not be read`); }
  if (!status) throw refuse(`deployment ${deploymentId} is not in the registry`);
  if (status.team !== "builder" || status.mode !== "manager") throw refuse(`deployment ${deploymentId} is ${status.team}/${status.mode ?? "default"}, not builder/manager`);
  if (status.status !== "running") throw refuse(`deployment ${deploymentId} is ${status.status}, not running`);
  if (!status.ticket_id) throw refuse(`deployment ${deploymentId} has no ticket`);
  if (status.runtime !== "pi" && status.runtime !== "claudecode" && !(operation === "Delegate" && status.runtime === "codex")) throw refuse(`deployment ${deploymentId} runs on an unsupported runtime`);
  let repoRoot = status.repo_root ?? status.repo;
  let tracked = false;
  if (operation === "Delegate") {
    try {
      const starts = (dependencies.events ?? getDeploymentEvents)(deploymentId).filter(event => event.event === "started");
      const start = starts[0];
      const binary = status.runtime === "codex" ? "cxpa" : status.runtime === "pi" ? "ppa" : "cpa";
      tracked = start?.note === `${binary}-run/v1 track-only`;
      if (status.runtime === "codex") {
        const dir = getDeployPaths(deploymentId).deployDir;
        const launch = JSON.parse(readFileSync(join(dir, "codex-launch.json"), "utf8"));
        if (!tracked || starts.length !== 1 || start?.deployment_id !== deploymentId || start.team !== "builder" ||
            start.mode !== "manager" || start.ticket_id !== status.ticket_id || start.runtime !== "codex" ||
            start.binary !== binary || start.repo !== status.repo || start.repo_root !== status.repo_root ||
            !status.repo || launch.cwd !== status.repo || !launch.nonce || launch.nonce !== environment.PA_CODEX_LAUNCH ||
            environment.PA_DEPLOYMENT_DIR !== dir || environment.PA_TRACK_ONLY !== "1" ||
            environment.PA_TICKET_ID !== status.ticket_id) throw Error();
      }
    } catch { throw refuse(`the start record of deployment ${deploymentId} could not be read`); }
    if (tracked && repoRoot) repoRoot = observeTrackedCheckout(repoRoot, process.env).primaryRoot;
  }
  const repo = repoRoot ? listRepos().find(entry => physical(entry.path) === physical(repoRoot)) : undefined;
  if (!repoRoot || !repo) throw refuse(`deployment ${deploymentId} is not bound to a registered repository`);
  const paths = getDeployPaths(deploymentId);
  return Object.freeze({ deploymentId, deploymentDirectory: paths.deployDir, activityLogPath: paths.activityLogPath, ticket: status.ticket_id,
    ...(tracked ? { tracked: true as const } : {}), repoKey: repo.name, repoRoot: physical(repoRoot), runtime: status.runtime, ...(status.pid ? { pid: status.pid } : {}) });
}

export function noteBuilderManagerActivity(caller: BuilderManagerCaller, body: string, partType: string, metadata?: Record<string, unknown>): void {
  appendActivityEvent(createActivityEvent({ deployId: caller.deploymentId, kind: "text", source: caller.runtime, body, partType, ...(metadata ? { metadata } : {}) }), caller.activityLogPath);
}
