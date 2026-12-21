import { TeamInstructionError } from "../../teams/team-instruction.js";
import { assertDeployResumeMode, DeployModeSelectionError, isDeployPlanningBudgetDiagnostic, isPlainInteractiveMode, resolveSessionKind, SessionDeclarationError, RuntimeCapabilityError, assertRuntimeCapabilities, parseDeployPlanningSeconds, resolveDeployMode, validateDeployRequestFields } from "../../deploy/index.js";
import type { CoreExecutionHooks, DeployRequest } from "../../deploy/index.js";
import { repositoryIsolationSelection, isReservedOrganizerRoute, assertRepositoryIsolationAvailable, assertRepositoryIsolationResumeAvailable, RepositoryIsolationUnavailableError } from "../../deploy/repository-isolation.js";
import { RogueOneConfig, RogueOneConfigError, isRogueOneCaptureDiagnostic } from "../../deploy/rogue-one-config.js";
import { runtimeForBinary } from "../../deploy/runtime-config.js";
import { supportsTicketWorktree } from "../../deploy/runtime-profile.js";
import { formatBoundedFiveFieldDiagnostic, resolveRepoExecutionPath } from "../../repos.js";
import { readGuardedLocalTextFile, assertNoSensitiveMatch } from "../../sensitive-patterns.js";
import { basename, resolve } from "node:path";
import { readReviewEvidenceFile, MAX_REVIEW_OBJECTIVE_BYTES, ReviewContractError } from "../../validation/review-contract.js";
import { loadTeamCandidate, loadTeamConfig, validateTeamSkillReferences } from "../../teams/index.js";
import { TicketStore } from "../../tickets/index.js";
import type { CliIo } from "../utils.js";

const STATUS_WAIT_OVERRIDE_ENV = "PA_STATUS_WAIT_TIMEOUT";

export function parseDeployArgs(argv: string[], binaryName = "pa-core"): { fields: Record<string, unknown> } | { error: string } {
  const [team, ...rest] = argv;
  if (!team || team.startsWith("-")) return { error: "team is required" };
  const fields: Record<string, unknown> = { team };
  const flagMap: Record<string, keyof DeployRequest | "objectiveFile"> = { "--mode": "mode", "--objective": "objective", "--objective-file": "objectiveFile", "--evaluate-deployment": "evaluateDeployment", "--repo": "repo", "--ticket": "ticket", "--timeout": "timeout", "--provider": "provider", "--model": "model", "--team-model": "teamModel", "--agent-model": "agentModel", "--resume": "resume", "--autonomy": "autonomy" };
  const booleanMap: Record<string, keyof DeployRequest> = { "--dry-run": "dryRun", "--background": "background", "--force": "force", "--list-modes": "listModes", "--validate": "validate", "--ticket-worktree": "ticketWorktree" };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    const booleanKey = booleanMap[arg];
    if (booleanKey) {
      fields[booleanKey] = true;
      continue;
    }
    const key = flagMap[arg];
    if (!key && (arg === "--interactive" || arg === "--direct")) return { error: `${arg} was removed. Foreground TUI is now the default; use --background for detached runs or --dry-run to preview.` };
    if (!key) return { error: `Unsupported deploy option: ${arg}` };
    const value = rest[i + 1];
    if (!value || value.startsWith("-")) return { error: `${arg} requires a value` };
    if (key === "objectiveFile") {
      try {
        const modeIndex = rest.lastIndexOf("--mode");
        let configuredTeam: ReturnType<typeof loadTeamConfig> | undefined;
        if (binaryName === "ppa" && team !== "requirements") {
          try { configuredTeam = loadTeamCandidate(team).config; } catch { /* Runtime still rejects unknown/malformed teams. */ }
        }
        const protectedReview = binaryName === "ppa" && (team === "requirements" || configuredTeam?.name === "requirements")
          && (modeIndex >= 0 ? rest[modeIndex + 1] === "review-auto" : (configuredTeam ?? loadTeamCandidate(team).config).default_mode === "review-auto");
        if (protectedReview) {
          const path = resolve(value);
          assertNoSensitiveMatch("path", path); assertNoSensitiveMatch("filename", basename(path));
          const bytes = readReviewEvidenceFile(path, MAX_REVIEW_OBJECTIVE_BYTES, "objectiveFile");
          let objective: string;
          try { objective = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
          catch { throw new ReviewContractError("REVIEW_UTF8", "objectiveFile", "must contain valid raw UTF-8 without replacement decoding"); }
          assertNoSensitiveMatch("content", objective);
          fields.objective = objective;
        } else fields.objective = readGuardedLocalTextFile(value);
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    }
    else fields[key] = key === "timeout" ? parseDeployPlanningSeconds(value) : value;
    i += 1;
  }
  return { fields };
}

export function printDeployModes(team: string, io: Required<CliIo>): number {
  const config = loadTeamConfig(team);
  const modes = config.deploy_modes ?? [];
  if (modes.length === 0) {
    io.stdout(`No deploy modes configured for ${team}.`);
    return 0;
  }
  io.stdout(`Deploy modes for ${team}:`);
  for (const mode of modes) io.stdout(`  ${mode.id.padEnd(18)} ${mode.label}`);
  return 0;
}

export function validateDeployConfig(team: string, io: Required<CliIo>, binaryName = "ppa", ticketWorktree = false): number {
  return validateCandidate(loadTeamCandidate(team), io, binaryName, ticketWorktree);
}

function validateCandidate(candidate: ReturnType<typeof loadTeamCandidate>, io: Required<CliIo>, binaryName: string, ticketWorktree: boolean): number {
  const config = candidate.config;
  let missingReferences;
  try { missingReferences = validateTeamSkillReferences(undefined, undefined, undefined, candidate); }
  catch (error) {
    if (!(error instanceof TeamInstructionError)) throw error;
    io.stderr(error.diagnostic("validate"));
    return 1;
  }
  if (missingReferences.length > 0) {
    if (ticketWorktree) {
      io.stderr(ticketWorktreeDiagnostic({
        source: "resolved team config managed-reference validation",
        reason: `team config validation failed: ${missingReferences.length} missing referenced file(s)`,
        correction: "fix the missing managed paths or team references; preserve checkout and authority evidence",
        resumeAction: "rerun the same PPA selection request with --validate after correcting the team config",
      }));
      return 1;
    }
    io.stderr(`Team config validation failed: ${missingReferences.length} missing referenced file(s) for ${config.name}.`);
    for (const reference of missingReferences) {
      io.stderr(`- ${reference.reference} (${reference.context}; ${reference.kind})`);
      io.stderr(`  attempted: ${reference.resolvedPath}`);
      io.stderr(`  team config: ${reference.teamConfigPath}`);
    }
    io.stderr(`Fix the missing path(s) or the team references, then rerun: ppa deploy ${config.name} --validate`);
    return 1;
  }
  const modes = config.deploy_modes ?? [];
  const configuredPairs = modes.filter((mode) => mode.provider !== undefined && mode.model !== undefined).length;
  const defaultPairs = modes.length - configuredPairs;
  io.stdout(`Valid team config: ${config.name}`);
  io.stdout(`Agents: ${config.agents.length}`);
  io.stdout(`Modes: ${modes.length}`);
  io.stdout(`Provider/model pairs: valid (${configuredPairs} configured, ${defaultPairs} adapter-default)`);
  io.stdout(`When both fields are absent, ${deployHelpProfile.defaultDescription}`);
  return 0;
}

interface DeployHelpProfile {
  runtime: string;
  providerDescription: string;
  modelDescription: string;
  defaultDescription: string;
}

const deployHelpProfile: DeployHelpProfile = {
  runtime: "Pi",
  providerDescription: "Pi provider (for example, `openai` or `openai-codex`; default: `openai-codex`)",
  modelDescription: "Pi model (default: `gpt-6.1-sol`; flat config: `openai/gpt-6.1-sol`)",
  defaultDescription: "PPA uses OpenAI Sol (`openai-codex` / `gpt-6.1-sol`)",
};

export function printDeployHelp(io: Required<CliIo>): void {
  const profile = deployHelpProfile;
  io.stdout("Usage: deploy <team> [options]");
  io.stdout("");
  io.stdout("Mode flags:");
  io.stdout("  --background        Run detached/headless");
  io.stdout(`  --dry-run           Generate primer and plan without invoking ${profile.runtime}`);
  io.stdout("  --list-modes        Print available deploy modes for the team");
  io.stdout("  --validate          Validate team config without deploying");
  io.stdout("");
  io.stdout("Deployment options:");
  io.stdout("  --mode <mode>       Deploy mode ID (required)");
  io.stdout("  --objective <text>  Inline objective override");
  io.stdout("  --objective-file <path>  Read objective from file");
  io.stdout("  --evaluate-deployment <id>  Generate evaluator primer objective for a completed deployment");
  io.stdout("  --repo <key|path>   Registered repository key or exact configured path");
  {
    io.stdout("                      Omit to infer an authenticated primary or linked worktree from CWD");
    io.stdout("                      A live orchestrator may identify its direct background implement child by key or exact canonical root");
    io.stdout("                      That parented identifier never selects execution: the protected parent worktree remains the only runtime root");
  }
  io.stdout("  --ticket <id>       Associate deployment with a ticket");
  {
    io.stdout("  --ticket-worktree   Select the ticket's existing authenticated worktree (non-builder; requires --ticket)");
    io.stdout("                     PPA CLI only, from canonical CWD; status-only selection, no new authority or return rights.");
    io.stdout("                     After normal interactive Pi exit, keep by default or confirm a guarded return of the exact lease.");
    io.stdout("                     Dry-run authenticates without spawning; resume requires the same ticket and physical checkout.");
    io.stdout("                     Excluded from builder, other binaries and Agent API; eligible mode rollout requires paired config validation (PAPC-038).");
  }
  io.stdout("  --force             Recover stale or malformed builder ownership evidence; never overrides a live owner or other guards");
  io.stdout("  --timeout <seconds>    Planning budget in positive whole seconds; does not stop the deployment");
  io.stdout("                         If omitted: PAPC mode, PAPC team, PA_MAX_RUNTIME, then 3600 seconds");
  io.stdout("                         Protected routes still apply their own finite bounds");
  io.stdout("  --resume <id>          Resume a prior deployment");
  io.stdout("  --autonomy <low|medium|high>  Override autonomy level (default: medium)");
  io.stdout("");
  io.stdout("Provider options:");
  io.stdout(`  --provider <name>      ${profile.providerDescription}`);
  io.stdout(`  --model <name>         ${profile.modelDescription}`);
  io.stdout("  --team-model <name>    Deprecated alias for --model; removal tracked by PAP-147");
  io.stdout("  --agent-model <name>   Rejected; per-agent overrides are tracked by PAP-148");
  io.stdout(`  Defaults:              ${profile.defaultDescription}`);
  io.stdout("  Config:                deploy_modes[].provider and deploy_modes[].model must both be present or both absent");
  {
    io.stdout("");
    io.stdout("Treehouse builder workflow:");
    io.stdout("  Canonical builder/orchestrator acquires or reuses the matching lease; an operator-prepared launch omits --repo from the exact leased CWD.");
    io.stdout("  Admission permits one live builder per repository/ticket and at most four live ticket builders per canonical repository.");
    io.stdout("  A direct background builder/implement may use the parent's registered key or exact canonical root and reuses only its authenticated parent checkout.");
    io.stdout("  Parented runtime CWD, PA_REPO, and PA_WORKTREE_ROOT remain the protected worktree; there is no canonical-root execution mode.");
    io.stdout("  Standalone implement must start from the free matching leased checkout with --repo omitted.");
    io.stdout("  PA locks finalize automatically, but Treehouse return never does: require clean committed state, no live owner, exact identities, fresh interactive Sinh approval, a durable ticket comment, then one conditional non-force return.");
    io.stdout("  PPA does not merge, rebase, delete branches, force-return, prune, destroy, clean up Treehouse, or provide a filesystem sandbox.");
  }
  io.stdout("");
  io.stdout("Rogue-one:");
  io.stdout("  PAPC mode configuration selects foreground general sessions (for example, ppa deploy rogue-one).");
  io.stdout("  It bypasses PA ticket/Git/lease/workflow/review admission, not identity, sensitive-input, runtime, hook, host, tool, logging, or registry boundaries.");
}

export async function runDeployCommand(argv: string[], io: Required<CliIo>, hooks: CoreExecutionHooks, binaryName = "ppa"): Promise<number> {
  const launcherRuntime = runtimeForBinary(binaryName);
  if (!launcherRuntime) {
    io.stderr("Deployment not started: only PPA can start deployments.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "unsupported deployment adapter", source: "CLI deploy admission",
      reason: "only PPA may execute deployments",
      correction: "ask the platform operator to review PPA CLI usage; impact: none; actor: requesting user; no approval to ask; prerequisite: preserve the original request",
      resumeAction: "retry only through PPA, which will check admission again",
    }));
    return 1;
  }
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    if (launcherRuntime === "claudecode") printClaudeCodeDeployHelp(io); else printDeployHelp(io);
    return 0;
  }
  // Detect raw intent before parsing: earlier invalid fields/options must not
  // escape the selection diagnostic boundary, regardless of flag order.
  const selectionIntent = argv.some((arg) => arg === "--ticket-worktree" || arg.startsWith("--ticket-worktree="));
  const reject = (reason: string): void => io.stderr(selectionIntent && !isRogueOneCaptureDiagnostic(reason) && !isDeployPlanningBudgetDiagnostic(reason) ? ticketWorktreeDiagnostic({
    source: "CLI deploy argument parsing and validation",
    reason: reason.startsWith("Unsupported deploy option:") ? "unsupported deploy option" : reason,
    correction: "provide valid supported CLI fields without sensitive input; preserve existing checkout and authority evidence",
    resumeAction: "retry the corrected PPA CLI request with the same exact ticket and selection flag",
  }) : reason);
  const parsed = parseDeployArgs(argv, binaryName);
  if ("error" in parsed) {
    reject(parsed.error);
    return 1;
  }
  const ticketWorktree = parsed.fields["ticketWorktree"] === true;
  const sharedFields = { ...parsed.fields };
  delete sharedFields["ticketWorktree"];
  let protectedReview = false;
  if (binaryName === "ppa" && (!sharedFields.mode || sharedFields.mode === "review-auto")) {
    try {
      const team = loadTeamCandidate(String(sharedFields.team)).config;
      protectedReview = team.name === "requirements" && (sharedFields.mode ?? team.default_mode) === "review-auto";
    } catch { /* Unknown teams retain the existing configuration error path. */ }
  }
  const validated = validateDeployRequestFields(sharedFields, protectedReview ? { objectiveFormat: "protected-review-json" } : {});
  if ("error" in validated) {
    if (!selectionIntent) for (const warning of validated.warnings ?? []) io.stderr(warning);
    reject(validated.error);
    return 1;
  }
  if (validated.warnings && !selectionIntent) {
    for (const warning of validated.warnings) io.stderr(warning);
  }
  if (ticketWorktree) {
    validated.request.ticketWorktree = true;
    validated.request.invocationChannel = "cli";
    const boundaryError = ticketWorktreeBoundaryError(binaryName, validated.request);
    if (boundaryError) {
      io.stderr(boundaryError);
      return 1;
    }
  }
  if (validated.request.listModes || validated.request.validate) {
    try {
      const candidate = loadTeamCandidate(validated.request.team);
      const actual = candidate.config;
      if (ticketWorktree && actual.name === "builder") { reject("resolved builder team cannot request selection-only intent"); return 1; }
      return validated.request.listModes ? printDeployModes(validated.request.team, io) : validateCandidate(candidate, io, binaryName, ticketWorktree);
    } catch (error) {
      if (error instanceof TeamInstructionError) {
        io.stderr(error.diagnostic(validated.request.listModes ? "list-modes" : "validate"));
        return 1;
      }
      if (error instanceof SessionDeclarationError) { io.stderr(error.message); return 1; }
      if (!selectionIntent) throw error;
      reject(error instanceof Error ? error.message : String(error)); return 1;
    }
  }
  // The adapter selects the authoritative configuration (including retained
  // snapshots). Keep an omitted planning override absent until that selection.
  const request = validated.request;
  if (launcherRuntime === "claudecode") {
    const blocker = claudeCodeRouteBlocker(request);
    if (blocker) { io.stderr(blocker); return 1; }
  }
  if (!hooks.deploy) {
    reject("Deployment execution requires an adapter hook");
    return 1;
  }

  // Validate selected configuration before adapter preflight, Git or ticket initialization.
  // Keep the request (and binaryName) intact: a missing selection is not a default rewrite.
  let plainInteractive: boolean;
  try {
    if (launcherRuntime === "pi" && RogueOneConfig.assertResumeTeam(request, "pi")) {
      // The Pi preflight owns original snapshot selection, without live PAPC.
      plainInteractive = false;
    } else {
      const team = loadTeamConfig(request.team);
      // Keep existing protection ahead of fresh mode parsing on resume, even
      // when a public selector has been relabelled as general.
      if (request.resume && !request.dryRun && resolveSessionKind(team, team.deploy_modes?.find(entry => entry.id === (request.mode ?? team.default_mode))).kind === "general") {
        assertRepositoryIsolationResumeAvailable(request.resume);
      }
      const mode = resolveDeployMode(team, request.mode);
      const general = resolveSessionKind(team, mode).kind === "general";
      if (general && request.team !== team.name) throw new DeployModeSelectionError("execution plan");
      assertRuntimeCapabilities(launcherRuntime, mode?.requires);
      plainInteractive = !general && !request.ticketWorktree && isPlainInteractiveMode(mode);
      if (launcherRuntime === "claudecode" && !isPlainInteractiveMode(mode)) {
        io.stderr(claudeCodeUnsupported(`mode ${team.name}/${mode?.id ?? "default"} needs a workflow profile that only Pi provides`,
          "choose a plain interactive mode (no document_profile or capability_policy), or launch this mode with ppa"));
        return 1;
      }
      const selection = repositoryIsolationSelection(team, mode, request, launcherRuntime);
      if (!request.dryRun || isReservedOrganizerRoute(selection)) {
        assertRepositoryIsolationAvailable(selection);
        assertRepositoryIsolationResumeAvailable(request.resume, undefined, selection);
      }
      assertDeployResumeMode(team, request.resume, general || plainInteractive ? mode : undefined);
    }
  }
  catch (error) {
    if (!(error instanceof TeamInstructionError || error instanceof DeployModeSelectionError || error instanceof RepositoryIsolationUnavailableError
      || error instanceof RogueOneConfigError || error instanceof SessionDeclarationError || error instanceof RuntimeCapabilityError)) throw error;
    io.stderr(error.message);
    return 1;
  }

  // Static Pi review admission must precede Git resolution and TicketStore's
  // effectful constructor. Keep the adapter gate too for non-CLI callers/rereads.
  const preflight = await hooks.deployPreflight?.(request);
  if (preflight) { io.stderr(preflight.reason); return 1; }

  const originalCwd = process.cwd();
  const parentedSelector = !plainInteractive && isParentedPpaImplementSelector(binaryName, request);
  let repository: ReturnType<typeof resolveRepoExecutionPath>;
  let canonicalRepoRoot: string;
  try {
    if (parentedSelector) {
      let invocation: ReturnType<typeof resolveRepoExecutionPath>;
      try {
        invocation = resolveRepoExecutionPath(undefined, originalCwd, { allowLinkedWorktreeCwd: true });
      } catch {
        throw new Error(parentedSelectorDiagnostic({
          source: "authenticated invocation CWD",
          reason: "the invocation CWD did not authenticate as one registered physical linked worktree",
          canonicalRoot: "unresolved",
          parentWorktree: "unresolved",
          invocationCwd: originalCwd,
          gitTopLevel: "unresolved",
          selectorRoot: "unresolved",
        }));
      }
      if (invocation.worktreeKind !== "linked" || invocation.worktreeRoot !== originalCwd) {
        throw new Error(parentedSelectorDiagnostic({
          source: "authenticated invocation CWD",
          reason: "the direct child must be invoked from the exact protected parent linked-worktree root",
          canonicalRoot: invocation.repoRoot,
          parentWorktree: invocation.worktreeRoot,
          invocationCwd: originalCwd,
          gitTopLevel: invocation.worktreeRoot,
          selectorRoot: "unresolved",
        }));
      }
      let selector: ReturnType<typeof resolveRepoExecutionPath>;
      try {
        selector = resolveRepoExecutionPath(request.repo, originalCwd);
      } catch {
        throw new Error(parentedSelectorDiagnostic({
          source: "explicit --repo canonical selector",
          reason: "the selector did not identify exactly one registered key or exact canonical repository root",
          canonicalRoot: invocation.repoRoot,
          parentWorktree: invocation.worktreeRoot,
          invocationCwd: originalCwd,
          gitTopLevel: invocation.worktreeRoot,
          selectorRoot: "unresolved",
        }));
      }
      if (selector.repoKey !== invocation.repoKey || selector.repoRoot !== invocation.repoRoot) {
        throw new Error(parentedSelectorDiagnostic({
          source: "explicit --repo canonical selector",
          reason: "the selector identified a different canonical repository than the protected parent worktree",
          canonicalRoot: invocation.repoRoot,
          parentWorktree: invocation.worktreeRoot,
          invocationCwd: originalCwd,
          gitTopLevel: invocation.worktreeRoot,
          selectorRoot: selector.repoRoot,
        }));
      }
      repository = invocation;
      canonicalRepoRoot = selector.repoRoot;
    } else {
      repository = resolveRepoExecutionPath(request.repo, originalCwd, {
        allowLinkedWorktreeCwd: request.repo === undefined && !request.ticketWorktree,
      });
      canonicalRepoRoot = repository.repoRoot;
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    io.stderr(request.ticketWorktree ? ticketWorktreeDiagnostic({
      source: "registered canonical repository resolver",
      reason,
      correction: "invoke from the exact registered canonical root or pass only its registered key or exact canonical root; never pass a linked-worktree path",
      resumeAction: "retry after the canonical repository selector and invocation CWD resolve to one registered repository",
    }) : reason);
    return 1;
  }

  if (request.ticketWorktree) {
    const ticketId = request.ticket!;
    let ticket: ReturnType<TicketStore["get"]>;
    try {
      ticket = new TicketStore().get(ticketId);
    } catch (error) {
      io.stderr(ticketWorktreeDiagnostic({
        source: "ticket store read",
        reason: error instanceof Error ? error.message : String(error),
        correction: "restore readable canonical ticket evidence without changing the ticket through selection admission",
        resumeAction: "retry after the exact ticket can be read and matched to the canonical repository",
      }));
      return 1;
    }
    if (!ticket || ticket.id !== ticketId) {
      io.stderr(ticketWorktreeDiagnostic({
        source: "exact ticket lookup",
        reason: `ticket ${ticketId} did not resolve to an exact canonical ticket record`,
        correction: "pass one existing canonical ticket ID with --ticket; aliases and missing tickets are not eligible",
        resumeAction: "retry after the exact ticket record exists and remains assigned to this work item",
      }));
      return 1;
    }
    if (ticket.project !== repository.repoKey) {
      io.stderr(ticketWorktreeDiagnostic({
        source: "ticket project and canonical repository registry",
        reason: `ticket ${ticket.id} belongs to project ${ticket.project}, but the canonical selector resolved ${repository.repoKey} at ${repository.repoRoot}`,
        correction: "invoke from or select the canonical repository registered for the ticket project",
        resumeAction: "retry only after the exact ticket project and canonical repository key agree",
      }));
      return 1;
    }
  }

  let result: Awaited<ReturnType<NonNullable<CoreExecutionHooks["deploy"]>>>;
  try {
    process.chdir(repository.repositoryCwd);
    const adapterRequest = request.repo === undefined && !request.ticketWorktree
      ? request
      : { ...request, repo: canonicalRepoRoot };
    result = await hooks.deploy(adapterRequest, { stderr: io.stderr });
  } catch (error) {
    if (!selectionIntent) throw error;
    reject(error instanceof Error ? error.message : String(error)); return 1;
  } finally {
    process.chdir(originalCwd);
  }
  if (result.status === "failed") {
    reject(result.reason ?? "Deployment failed");
    return 1;
  }
  const label = result.status === "success" ? "completed" : "pending";
  io.stdout(`Deployment ${label}: ${result.deploymentId ?? "(adapter-managed)"}`);
  return 0;
}

/** CPA supports fresh foreground interactive sessions, including general modes. */
function claudeCodeUnsupported(reason: string, correction: string): string {
  return "Deployment not started: this request is not supported by CPA.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "unsupported CPA deployment route; no session was started", source: "CPA deploy admission",
    reason, correction,
    resumeAction: "retry the corrected cpa deploy command; admission will be checked again",
  });
}

function claudeCodeRouteBlocker(request: DeployRequest): string | undefined {
  if (request.resume) return claudeCodeUnsupported("CPA sessions cannot be resumed through PA", "start a new session with cpa deploy, without --resume");
  if (request.background) return claudeCodeUnsupported("CPA runs foreground sessions only", "remove --background, or use ppa for background work");
  if (request.force) return claudeCodeUnsupported("--force has no meaning for a CPA session, which takes no repository ownership", "remove --force");
  return undefined;
}

function printClaudeCodeDeployHelp(io: Required<CliIo>): void {
  io.stdout("Usage: deploy <team> [options]");
  io.stdout("");
  io.stdout("Starts one foreground Claude Code session for a PA team and mode.");
  io.stdout("");
  io.stdout("Options:");
  io.stdout("  --mode <id>          Deploy mode (default: the team's default_mode)");
  io.stdout("  --list-modes        List the team's modes and exit");
  io.stdout("  --validate          Check the team configuration and exit");
  io.stdout("  --ticket <id>        Ticket this session works on");
  io.stdout("  --ticket-worktree    Select the ticket's existing linked checkout (non-Builder; requires --ticket)");
  io.stdout("  --objective <text>   Extra objective for this session");
  io.stdout("  --repo <key|path>    Registered repository to run in (default: the current repository)");
  io.stdout("  --model <id>         Claude model (default: the CPA default model)");
  io.stdout("  --dry-run           Write the primer and print the launch plan without starting Claude Code");
  io.stdout("");
  io.stdout("General sessions (for example, cpa deploy rogue-one) run when CPA provides the mode's required capabilities.");
  io.stdout("Not supported by CPA: --resume, --background, --force, or modes");
  io.stdout("with a document_profile or capability_policy. Use ppa for modes that need those profiles.");
  io.stdout("");
  io.stdout("Builder: builder/implement and builder/manager need --ticket. Implement runs in the ticket's");
  io.stdout("Treehouse checkout under its single-writer lease. Manager runs at the canonical root behind");
  io.stdout("the repository write guard; use cpa delegate and cpa builder-writer inside it.");
}

function ticketWorktreeBoundaryError(binaryName: string, request: DeployRequest): string | undefined {
  if (!supportsTicketWorktree(runtimeForBinary(binaryName), binaryName) || request.invocationChannel !== "cli") {
    return ticketWorktreeDiagnostic({
      source: "Runtime workspace capability and invocation channel",
      reason: "--ticket-worktree needs a runtime adapter that supports selecting existing ticket checkouts through the CLI",
      correction: "Use ppa deploy or cpa deploy. Impact: inspection is read-only and a launch starts a session. Actor: operator. New approval: existing admission rules apply. Prerequisite: a linked ticket checkout",
      resumeAction: "retry through a supported CLI; admission will be checked again",
    });
  }
  if (!request.ticket) {
    return ticketWorktreeDiagnostic({
      source: "CLI request fields",
      reason: "--ticket-worktree requires one exact --ticket value",
      correction: "add the canonical ticket ID with --ticket",
      resumeAction: "retry after confirming the ticket identifies this exact work item",
    });
  }
  if (request.team === "builder") {
    return ticketWorktreeDiagnostic({
      source: "existing builder authority policy",
      reason: "builder deployments use their existing authenticated Treehouse admission and cannot request selection-only ticket-worktree intent",
      correction: "remove --ticket-worktree for builder or choose an eligible non-builder team without changing its mode permissions",
      resumeAction: "retry only through the existing builder workflow or an operator-authorized non-builder PPA request",
    });
  }
  return undefined;
}

function ticketWorktreeDiagnostic(input: { source: string; reason: string; correction: string; resumeAction: string }): string {
  return formatBoundedFiveFieldDiagnostic({
    condition: "ticket-worktree invocation boundary rejected",
    ...input,
  });
}

function isParentedPpaImplementSelector(binaryName: string, request: DeployRequest): boolean {
  return binaryName === "ppa"
    && request.team === "builder"
    && request.mode === "implement"
    && request.background === true
    && request.repo !== undefined
    && process.env["PA_TEAM"] === "builder"
    && process.env["PA_MODE"] === "orchestrator"
    && Boolean(process.env["PA_DEPLOYMENT_ID"])
    && Boolean(process.env["PA_DEPLOYMENT_DIR"]);
}

function parentedSelectorDiagnostic(input: {
  source: string;
  reason: string;
  canonicalRoot: string;
  parentWorktree: string;
  invocationCwd: string;
  gitTopLevel: string;
  selectorRoot: string;
}): string {
  return formatBoundedFiveFieldDiagnostic({
    condition: "parent-addressed PPA repository selector admission",
    source: input.source,
    reason: `${input.reason}; expected canonical_root=${input.canonicalRoot} parent_worktree=${input.parentWorktree}; observed selector_root=${input.selectorRoot} invocation_cwd=${input.invocationCwd} git_top_level=${input.gitTopLevel}`,
    correction: "preserve the parent checkout and pass only its registered key or exact canonical root; do not pass a worktree or alternate path",
    resumeAction: "the live orchestrator may retry one direct background implement only after protected parent and invocation evidence agree",
  });
}

export { STATUS_WAIT_OVERRIDE_ENV };
