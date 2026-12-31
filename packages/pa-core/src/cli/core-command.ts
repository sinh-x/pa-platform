import { basename } from "node:path";
import { runOperationCommand } from "./commands/operation.js";
import type { AdvisoryOperationHost } from "../operations/service.js";
import { resolveAdvisoryOperationHost } from "../operations/host.js";
import type { CoreExecutionHooks } from "../deploy/index.js";
import { runTemplateCommand, type TemplateCliHost } from "./commands/template.js";
import { runBranchCommand } from "./commands/branch.js";
import { runArtifactCommand } from "./commands/artifact.js";
import { runCodeCtxCommand } from "./commands/codectx.js";
import { runRegistryCommand } from "./commands/registry.js";
import { runBoardCommand } from "./commands/board.js";
import { runTeamsCommand } from "./commands/teams.js";
import { runReposCommand } from "./commands/repos.js";
import { runRepositoryCommand } from "./commands/repository.js";
import { runRepoSetupOperatorCommand, type RepoOperatorCliHost } from "./commands/repo-setup.js";
import { runSensitivePolicyCommand, type SensitivePolicyCliHost } from "./commands/sensitive-policy.js";
import { runDeployCommand, STATUS_WAIT_OVERRIDE_ENV } from "./commands/deploy.js";
import { runEvaluateCommand } from "./commands/evaluate.js";
import { runTicketCommand } from "./commands/ticket.js";
import { runBulletinCommand } from "./commands/bulletin.js";
import { runBuilderWriterCommand, runDelegateCommand, type BuilderCliCapabilities } from "./commands/builder.js";
import { runHealthCommand } from "./commands/health.js";
import { runTrashCommand } from "./commands/trash.js";
import { runWorktreeCommand } from "./commands/worktree.js";
import { runWorktreeReturnCommand } from "./commands/worktree-return.js";
import { runTimersCommand } from "./commands/timers.js";
import { runSignalCommand } from "./commands/signal.js";
import { runScheduleCommand, runRemoveTimerCommand } from "./commands/schedule.js";
import { runServeCommand } from "./commands/serve.js";
import { runContextCommand } from "./commands/context.js";
import { runStatusCommand, compactActivityTail, isProcessGroupAlive, sendProcessGroupSignal } from "./commands/status.js";
import { runSemanticCommand } from "./commands/semantic.js";
import type { CliIo } from "./utils.js";
import { isProcessAlive, normalizeIo } from "./utils.js";

export type { CliIo } from "./utils.js";

export { STATUS_WAIT_OVERRIDE_ENV };

export { compactActivityTail };

export interface RunCoreCommandOptions {
  hooks?: CoreExecutionHooks;
  /** Authenticated native operation host; not an argv permission override. */
  operationHost?: AdvisoryOperationHost | null;
  io?: CliIo;
  now?: Date;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  processAlive?: (pid: number) => boolean;
  processGroupAlive?: (pid: number) => boolean;
  sendProcessSignal?: (pid: number, signal: NodeJS.Signals) => void;
  beforePiSupervisorLivenessCheck?: (evidence: { supervisorPid: number }) => void | Promise<void>;
  binaryName?: string;
  /** Trusted embedding/test seam; never populated from argv. */
  templateHost?: TemplateCliHost;
  /** Trusted native test/embedding seam; never derived from argv/environment. */
  repoOperatorHost?: RepoOperatorCliHost;
  /** Trusted native fixture only; never an agent tool or argv field. */
  sensitivePolicyHost?: SensitivePolicyCliHost;
  /** The calling runtime's Builder capability tiers; never read from argv. */
  builderCapabilities?: BuilderCliCapabilities;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export async function runCoreCommand(argv: string[], opts: RunCoreCommandOptions = {}): Promise<number> {
  const io = normalizeIo(opts.io);
  const [command, ...rest] = argv;
  try {
    if (!command || command === "help" || command === "--help" || command === "-h") {
      printHelp(io, opts.binaryName ?? defaultBinaryName());
      return 0;
    }
    if (command === "operation" && opts.binaryName === "ppa") {
      let host = opts.operationHost ?? null;
      try { if (opts.operationHost === undefined) host = resolveAdvisoryOperationHost("pi"); } catch { /* unavailable locally, never fallback authority */ }
      return runOperationCommand(rest, io, "pi", host);
    }
    if (command === "template" && opts.binaryName === "ppa") return runTemplateCommand(rest, io, opts.templateHost);
    if (command === "artifact") return runArtifactCommand(rest, io);
    if (command === "repo-setup") return runRepoSetupOperatorCommand(rest, io, opts.repoOperatorHost);
    if (command === "sensitive-policy" && opts.binaryName === "ppa") return runSensitivePolicyCommand(rest, io, opts.sensitivePolicyHost);
    if (command === "repos") return runReposCommand(rest, io);
    if (command === "repository") return runRepositoryCommand(rest, io, opts.hooks?.readOnlyHelperContext);
    if (command === "context") return runContextCommand(rest, io, opts.binaryName ?? defaultBinaryName());
    if (command === "status") return runStatusCommand(rest, io, opts.now ?? new Date(), {
      sleep: opts.sleep ?? defaultSleep,
      clock: opts.clock ?? Date.now,
      processAlive: opts.processAlive ?? isProcessAlive,
      processGroupAlive: opts.processGroupAlive ?? opts.processAlive ?? isProcessGroupAlive,
      sendProcessSignal: opts.sendProcessSignal ?? sendProcessGroupSignal,
      ...(opts.beforePiSupervisorLivenessCheck ? { beforePiSupervisorLivenessCheck: opts.beforePiSupervisorLivenessCheck } : {}),
    });
    // Programmatic callers have no adapter identity unless they supply one. argv[1]
    // is only a display label (and may be a test or embedding application).
    if (command === "deploy") return runDeployCommand(rest, io, opts.hooks ?? {}, opts.binaryName ?? "ppa");
    if (command === "evaluate") return runEvaluateCommand(rest, io, opts.hooks ?? {});
    if (command === "serve" || command === "stop" || command === "restart" || command === "serve-status") return runServeCommand(command, rest, io);
    if (command === "schedule") return runScheduleCommand(rest, io);
    if (command === "remove-timer") return runRemoveTimerCommand(rest, io);
    if (command === "board") return runBoardCommand(rest, io, opts.hooks?.readOnlyHelperContext);
    if (command === "branch") return runBranchCommand(rest, io, opts.hooks?.readOnlyHelperContext);
    if (command === "teams") return runTeamsCommand(rest, io);
    if (command === "registry") return runRegistryCommand(rest, io);
    if (command === "ticket") return runTicketCommand(rest, io, opts.binaryName === "ppa");
    if (command === "bulletin") return runBulletinCommand(rest, io);
    if (command === "delegate") return runDelegateCommand(rest, io, opts.binaryName ?? defaultBinaryName(), opts.builderCapabilities);
    if (command === "builder-writer") return runBuilderWriterCommand(rest, io, opts.binaryName ?? defaultBinaryName(), opts.builderCapabilities);
    if (command === "health") return runHealthCommand(rest, io);
    if (command === "trash") return runTrashCommand(rest, io);
    if (command === "worktree" && opts.binaryName === "ppa") return runWorktreeCommand(rest, io);
    if (command === "worktree-return") return await runWorktreeReturnCommand(rest, io, opts.binaryName ?? defaultBinaryName());
    if (command === "codectx") return runCodeCtxCommand(rest, io);
    if (command === "timers") return runTimersCommand(rest, io);
    if (command === "signal") return runSignalCommand(rest, io);
    if (command === "semantic") return runSemanticCommand(rest, io);
    if (command === "facts") {
      const { runFactsCommand } = await import("../facts/command.js");
      return await runFactsCommand(rest, io, opts.now, opts.clock ?? (opts.now ? () => opts.now!.getTime() : Date.now));
    }
    if (command === "usage") {
      // Loaded only for this command (PAP-404): the usage report stays out of every other route.
      const { runUsageCommand } = await import("../usage/command.js");
      return runUsageCommand(rest, io, { binaryName: opts.binaryName ?? defaultBinaryName(), ...(opts.now ? { now: opts.now } : {}) });
    }
    io.stderr(`Unknown command: ${command}`);
    printHelp(io, opts.binaryName ?? defaultBinaryName());
    return 1;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function printHelp(io: Required<CliIo>, binaryName: string): void {
  io.stdout(`Usage: ${binaryName} <command> [options]`);
  io.stdout("");
  io.stdout("Commands:");
  if (binaryName === "ppa") io.stdout("  operation           Factual capabilities/checks; explicit pa-operation-result/v1 format");
  if (binaryName === "ppa") {
    io.stdout("  template            Selected canonical templates (unsigned, read-only)");
    io.stdout("  sensitive-policy    Operator-managed project rules (foundation; effects unavailable)");
    io.stdout("  sessions            List verified-open local Pi processes; dashboard --help for a local view");
  }
  if (binaryName === "cpa") {
    io.stdout("  profile             Show Claude Code runtime capabilities");
    io.stdout("  trust               Check or explicitly update Claude Code directory trust");
  }
  io.stdout("  artifact            Render companions; owned review requires selected managed runtime");
  io.stdout("  status              Show deployment status and activity");
  io.stdout("  context             Show read-only PA, ticket, and Git context for a deployment");
  io.stdout("  deploy              Deploy a team configuration");
  io.stdout("  evaluate            Evaluate a deployment");
  io.stdout("  serve               Start the Agent API server");
  io.stdout("  stop                Stop the Agent API server");
  io.stdout("  restart             Restart the Agent API server");
  io.stdout("  serve-status        Show server status");
  io.stdout("  schedule            Schedule a recurring deployment timer");
  io.stdout("  remove-timer        Remove a scheduled timer");
  io.stdout("  board               Display the project board");
  io.stdout("  branch              Manage feature branches");
  io.stdout("  teams               List teams or show team details");
  io.stdout("  registry            Manage the deployment registry");
  io.stdout("  ticket              Manage tickets");
  io.stdout("  bulletin            Manage bulletins");
  io.stdout("  delegate            Builder Manager: print the command that starts the child Implement session");
  io.stdout("  builder-writer      Builder Manager: claim, release or inspect the ticket checkout writer lease");
  io.stdout("  health              Show system health report");
  io.stdout("  trash               Manage trash");
  if (binaryName === "ppa") io.stdout("  worktree            List slots or confirm individual ticket worktree returns");
  io.stdout("  worktree-return     Preview, inspect policy, adopt or reconcile leases");
  io.stdout("  codectx             Manage code context");
  io.stdout("  timers              List active systemd timers");
  io.stdout("  signal              Manage signals");
  io.stdout("  semantic            Semantic briefing");
  io.stdout("  facts               Check or refresh Daily Facts, or rebuild the offline dashboard");
  io.stdout("  usage               Daily AI usage from saved Pi, Claude Code and Codex sessions (read-only)");
  io.stdout("  repos               List registered repositories");
  io.stdout("  repository          Inspect or safely quarantine repository ownership evidence");
  io.stdout("  repo-setup          Operator-only catalogue approval and credential lifecycle");
  io.stdout("");
  io.stdout("Run '<command> --help' for detailed usage of a specific command.");
}

function defaultBinaryName(): string {
  return basename(process.argv[1] ?? "") || "pa-core";
}
