import type { ActivityEvent } from "../activity/index.js";
import type { RuntimeName } from "../types.js";

export type { ActivityEvent } from "../activity/index.js";

export interface HookConfig {
  deploymentId: string;
  deploymentDir: string;
  activityLogPath: string;
  sensitivePatternsPath?: string;
  env?: Record<string, string>;
  executionPlan?: import("../deploy/plan.js").ExecutionPlan;
}

export interface ToolReference {
  runtime: RuntimeName;
  markdown: string;
}

export interface RepositoryLeaseHandoff {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  repositoryGitDir: string;
  repositoryGitCommonDir: string;
  slot?: "orchestrator" | "implement";
  ownershipToken: string;
  /** Matching repo/ticket concurrency authority transferred with the owner. */
  ticketSlot?: import("../deploy/ticket-concurrency.js").RepositoryTicketSlotHandoff;
}

/** Internal child-supervisor handoff; it never contains the parent capability. */
export interface RepositoryBorrowerHandoff {
  canonicalRepoRoot: string;
  worktreeRoot?: string;
  repositoryGitDir: string;
  repositoryGitCommonDir: string;
  borrowerToken: string;
  parentDeploymentId: string;
  deploymentId: string;
  approvedMutationPaths?: readonly string[];
}

type RuntimeRepositoryLeaseHandoff = Omit<RepositoryLeaseHandoff, "repositoryGitDir" | "repositoryGitCommonDir"> & Partial<Pick<RepositoryLeaseHandoff, "repositoryGitDir" | "repositoryGitCommonDir">>;
type RuntimeRepositoryBorrowerHandoff = Omit<RepositoryBorrowerHandoff, "repositoryGitDir" | "repositoryGitCommonDir"> & Partial<Pick<RepositoryBorrowerHandoff, "repositoryGitDir" | "repositoryGitCommonDir">>;

export interface SpawnOpts {
  primerPath: string;
  deployId: string;
  mode: "foreground" | "background" | "dry-run";
  model?: string;
  autonomy?: string;
  env?: Record<string, string>;
  /** Legacy caller metadata; Pi deployments do not enforce a runtime
   * deadline. Tool, readiness, cancellation and cleanup bounds are independent. */
  timeoutMs?: number;
  logFile?: string;
  sessionName?: string;
  sessionId?: string;
  /** Receives the direct runtime child PID as soon as launch establishes it. */
  onPid?: (pid: number) => void;
  /** Trusted foreground Pi admission callback, while the observed child is an
   * inert exec gate. Must finish synchronously before ANY runtime code starts. */
  beforeRuntimeStart?: (pid: number) => void;
  /** Token-authenticated repository ownership transferred to a background supervisor. */
  repositoryLease?: RuntimeRepositoryLeaseHandoff;
  /** Token-authenticated borrowed authority transferred without parent ownership. */
  repositoryBorrower?: RuntimeRepositoryBorrowerHandoff;
  executionPlan?: import("../deploy/plan.js").ExecutionPlan;
  /** Extra directories the session may work in besides its start directory, where the runtime needs them named. */
  additionalDirectories?: readonly string[];
}

export interface ResumeOpts extends SpawnOpts {
  sessionId: string;
  /** Original deployment identity for adapters with an immutable host contract.
   * Correlation only, never an execution or source-access grant. */
  resumedFromDeploymentId?: string;
}

export interface SpawnResult {
  // Optional: foreground TUI runs cannot capture a session identifier without
  // breaking the inherited-stdio TUI. Adapters return undefined when no real
  // token was observed; consumers must not write that as a resumable session id.
  sessionId?: string;
  exitCode: number;
  logFile?: string;
  metadata?: Record<string, unknown>;
  errorMessage?: string;
}

export interface RuntimeAdapter {
  readonly name: RuntimeName;
  readonly defaultModel: string;
  readonly sessionFileName: string;
  spawn(opts: SpawnOpts): Promise<SpawnResult> | SpawnResult;
  resume(opts: ResumeOpts): Promise<SpawnResult> | SpawnResult;
  extractActivity(deployDir: string): Promise<ActivityEvent[]> | ActivityEvent[];
  installHooks(targetDir: string, config: HookConfig): Promise<void> | void;
  describeTools(): ToolReference;
  allocateSessionId?(): string;
}
