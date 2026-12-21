// CPA deployment lifecycle (PAP-405): one fresh foreground Claude Code session
// for an ordinary interactive or general mode. pa-core owns admission, the plan, the
// primer and the registry; this file translates them into a launch and reports back.
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import {
  PA_PI_EXECUTION_MODE_ENV, appendActivityEvent, assertRepositoryGitIdentity, assertRepositoryIsolationAvailable, assertRuntimeCapabilities,
  createActivityEvent, deployPlanningBudgetDiagnostic, emitPidEvent, emitStartedEvent, LEGACY_GENERAL_NOTICE,
  captureTeamInstruction, configuredClaudeCodeModel, ensureDeployDir, generatePrimer, getDeployPaths, getDeploymentEvents, isPlainInteractiveMode, resolveSessionKind, loadConfig, loadTeamConfig,
  readPiForegroundCompletion, clearPiForegroundCompletion, reconcileTerminalRegistryEvent, redactDiagnostic, renderEnvVarsBlock,
  repositoryIsolationSelection, resolveDeployMode, resolveDeployPlanningBudget, resolveExecutionPlan, resolveRepoExecutionPath, RogueOneConfig, rogueOneAuditNotice,
  validateDeployRequestFields, withOrdinaryRepositoryStartup, TERMINAL_FALLBACK_SUMMARY,
  type CoreExecutionHooks, type DeployDiagnostics, type DeployHookResult, type DeployMode, type DeployRequest, type ExecutionPlan,
  type PaEnvKey, type RegistryEvent, type RuntimeAdapter, type TeamConfig,
  REPOSITORY_WRITE_GUARD_ENV, TreehouseClient, admitBuilderImplement, admitBuilderManager, approvedPlanReferences, bareBuilderMode,
  formatBoundedFiveFieldDiagnostic, selectTicketWorktree, TICKET_WORKTREE_SELECTION_FILE,
  type BuilderImplementSession, type BuilderManagerSession, type BuilderSessionDependencies,
} from "@pa-platform/pa-core";
import { ClaudeCodeAdapter, resumeUnsupportedDiagnostic } from "./adapter.js";
import { CLAUDE_CODE_PROFILE_VERSION } from "./profile.js";
import { claudeTrustWarning } from "./trust.js";

export const CLAUDE_DEFAULT_MODEL_ENV = "PA_CPA_DEFAULT_MODEL";
export const CLAUDE_PERMISSION_MODE_ENV = "PA_CPA_PERMISSION_MODE";
const ANTHROPIC = "anthropic";

export function createClaudeHooks(adapter: RuntimeAdapter = new ClaudeCodeAdapter(), builderSession: BuilderSessionDependencies = {}): CoreExecutionHooks {
  return { deploy: (request, diagnostics) => deployWithClaude(request, adapter, diagnostics, builderSession) };
}

/** Parent directories of the repository's Treehouse checkouts, so a Manager can edit in the ticket checkout after a writer claim. */
export function treehousePoolDirectories(repoRoot: string, treehouse: TreehouseClient = new TreehouseClient()): string[] {
  try { return [...new Set(treehouse.status(repoRoot).map(entry => dirname(dirname(entry.path))))].filter(path => path !== "/").sort(); }
  catch { return []; }
}

export function createDefaultClaudeHooks(): CoreExecutionHooks { return createClaudeHooks(); }

export interface ClaudeModelSelection {
  /** Undefined means "let Claude Code use its own default model". */
  model?: string;
  source: "cli" | "mode" | "team" | "config" | "environment" | "claude-default";
}

/**
 * Claude Code runs Anthropic models only. Precedence: CLI; the mode's then the
 * team's `claudecode_model`; the mode's provider/model pair when it names
 * anthropic; `defaults.claudecode.model` in the platform config;
 * PA_CPA_DEFAULT_MODEL; then Claude Code's own default. A pair that names
 * another provider belongs to another runtime and is ignored here.
 */
export function resolveClaudeModel(request: Pick<DeployRequest, "provider" | "model" | "teamModel">, mode: DeployMode | undefined, env: NodeJS.ProcessEnv = process.env, team?: Pick<TeamConfig, "claudecode_model">, configDefault?: string): ClaudeModelSelection | { error: string } {
  const bare = (model: string): string => model.startsWith(`${ANTHROPIC}/`) ? model.slice(ANTHROPIC.length + 1) : model;
  if (request.provider !== undefined && request.provider !== ANTHROPIC) return { error: `CPA supports the ${ANTHROPIC} provider only; --provider ${redactDiagnostic(request.provider)} cannot be used. Remove --provider or use ppa.` };
  const cliModel = request.model ?? request.teamModel;
  if (cliModel !== undefined) {
    if (cliModel.includes("/") && !cliModel.startsWith(`${ANTHROPIC}/`)) return { error: `CPA supports ${ANTHROPIC} models only; --model ${redactDiagnostic(cliModel)} names another provider. Choose a Claude model or use ppa.` };
    return { model: bare(cliModel), source: "cli" };
  }
  const configured = configuredClaudeCodeModel(team, mode);
  if (configured) return { model: bare(configured.model), source: configured.source };
  if (mode?.provider === ANTHROPIC && mode.model) return { model: bare(mode.model), source: "mode" };
  if (configDefault?.trim()) return { model: bare(configDefault.trim()), source: "config" };
  const fallback = env[CLAUDE_DEFAULT_MODEL_ENV]?.trim();
  return fallback ? { model: bare(fallback), source: "environment" } : { source: "claude-default" };
}

function bounded(error: unknown): string {
  const text = redactDiagnostic(error instanceof Error ? error.message : String(error));
  return text.length > 2000 ? `${text.slice(0, 1997)}...` : text;
}

function failed(request: DeployRequest, reason: string, deploymentId?: string): DeployHookResult {
  return { status: "failed", team: request.team, mode: request.mode ?? null, reason, ...(deploymentId ? { deploymentId } : {}) };
}

function selectionFailure(error: unknown): string {
  return formatBoundedFiveFieldDiagnostic({
    condition: "Ticket checkout not selected; no Claude Code session was started",
    source: "Registered repository, durable ticket, Treehouse lease and physical Git verification",
    reason: bounded(error),
    correction: "Ask Builder Manager to inspect the ticket and create or link its checkout if missing. Impact: none to ask. Actor: operator. New approval: not necessary to ask; separate authority is required for any fix. Prerequisite: preserve existing checkout and ownership evidence",
    resumeAction: "Retry only after the verified lease and materialized ticket branch agree. Selection is checked again and never creates or returns a checkout",
  });
}

function deploymentContext(plan: ExecutionPlan, team: TeamConfig, deploymentId: string): string {
  return `<deployment-context>\ndeployment_id: ${deploymentId}\nteam_name: ${team.name}\nmode: ${plan.mode}\nticket_id: ${plan.ticket ?? "none"}\ncwd: ${plan.repositoryCwd}\nrepo: ${plan.repositoryCwd}\nobjective: ${plan.objective}\ntimeout_seconds: ${plan.timeoutSeconds}\ndeployment_runtime_limit: none\n${renderEnvVarsBlock(plan.environment)}\n</deployment-context>`;
}

export async function deployWithClaude(request: DeployRequest, adapter: RuntimeAdapter = new ClaudeCodeAdapter(), diagnostics?: DeployDiagnostics, builderSession: BuilderSessionDependencies = {}): Promise<DeployHookResult> {
  // The CLI gate rejects these first; direct callers get the same answers.
  if (request.resume) return failed(request, resumeUnsupportedDiagnostic());
  if (request.background) return failed(request, "Deployment not started: CPA runs foreground sessions only.");
  if (request.invocationChannel === "agent-api" || request.force || request.runtime !== undefined || adapter.name !== "claudecode") {
    return failed(request, "Deployment not started: this request is not supported by the CPA foreground CLI route.");
  }
  const input = validateDeployRequestFields({ team: request.team, objective: request.objective });
  if ("error" in input) return failed(request, input.error);
  request = { ...request, objective: input.request.objective };

  let team: TeamConfig, mode: DeployMode | undefined;
  try {
    team = loadTeamConfig(request.team);
    mode = resolveDeployMode(team, request.mode);
    assertRuntimeCapabilities("claudecode", mode?.requires);
    assertRepositoryIsolationAvailable(repositoryIsolationSelection(team, mode, request, "claudecode"));
  } catch (error) { return failed(request, bounded(error)); }
  const kind = resolveSessionKind(team, mode);
  if (kind.kind === "general" && request.team !== team.name) return failed(request, "Deployment not started: the selected general mode does not match its configured team identity.");
  if (!isPlainInteractiveMode(mode)) return failed(request, `Deployment not started: mode ${team.name}/${mode?.id ?? "default"} needs a workflow profile that only Pi provides. Use ppa for this mode.`);

  const budget = resolveDeployPlanningBudget({ timeout: request.timeout, mode, team });
  if ("invalid" in budget) return failed(request, deployPlanningBudgetDiagnostic(budget.invalid));
  const selection = resolveClaudeModel(request, mode, process.env, team, loadConfig().defaults?.claudecode?.model);
  if ("error" in selection) return failed(request, `Deployment not started: ${selection.error}`);

  let selected: ReturnType<typeof selectTicketWorktree> | undefined;
  if (request.ticketWorktree) {
    try { selected = selectTicketWorktree(request, mode?.id ?? "default", process.cwd(), { treehouse: builderSession.treehouse }, team.name); }
    catch (error) { return failed(request, selectionFailure(error)); }
  }
  const deploymentId = `d-${randomBytes(3).toString("hex")}`;
  const deployDir = ensureDeployDir(deploymentId);
  const paths = getDeployPaths(deploymentId);
  const ticket = request.ticket || process.env["PA_TICKET_ID"] || undefined;
  const modelLabel = selection.model ?? "claude-code-default";
  const environment: Partial<Record<PaEnvKey, string>> = {
    PA_DEPLOYMENT_ID: deploymentId, PA_DEPLOYMENT_DIR: deployDir, PA_ACTIVITY_LOG: paths.activityLogPath,
    PA_TEAM: team.name, PA_MODE: mode?.id ?? "", PA_TICKET_ID: ticket ?? "", PA_REPO: request.repo ?? "",
    PA_PROVIDER: ANTHROPIC, PA_MODEL: modelLabel, PA_TEAM_MODEL: request.teamModel ?? "", PA_AGENT_MODEL: request.agentModel ?? "",
  };

  // Bare Builder (PAP-406): Implement works in the ticket checkout under its writer
  // lease; Manager stays at the canonical root behind the write guard. Same pa-core
  // admission as Pi. A dry run plans at the launch directory and takes no effect.
  const bare = request.dryRun ? undefined : bareBuilderMode(team.name, mode);
  let session: BuilderImplementSession | BuilderManagerSession | undefined;
  const releaseSession = (): void => {
    const status = session?.release();
    if (status && !["released", "none", "absent", "token-mismatch"].includes(status)) process.stderr.write(`Writer lease not released for deployment ${deploymentId} (${status}). The next launch replaces it once this process has ended.\n`);
    session = undefined;
  };
  let plan: ExecutionPlan;
  let retained: RogueOneConfig | undefined;
  let retainedRoot: string | undefined;
  try {
    if (bare) {
      const admission = { ticket, repo: request.repo, cwd: process.cwd(), runtime: "claudecode" as const, deploymentId, deploymentDirectory: deployDir };
      session = bare === "implement" ? admitBuilderImplement(admission, builderSession) : admitBuilderManager(admission, builderSession);
    }
    const { repo: _repo, ...withoutRepo } = request;
    if (kind.kind === "general") {
      const repository = selected?.evidence ?? resolveRepoExecutionPath(request.repo, process.cwd(), { allowLinkedWorktreeCwd: request.repo === undefined });
      retained = RogueOneConfig.capture({ deploymentId, runtime: "claudecode", repoKey: repository.repoKey, repoRoot: repository.repoRoot, worktreeRoot: repository.worktreeRoot, ticket },
        { ...request, timeout: budget.seconds }, team, { provider: ANTHROPIC, model: modelLabel, source: selection.source === "cli" ? "cli" : selection.source === "mode" ? "mode" : "default" });
      retainedRoot = retained.materialize(deploymentId);
    }
    plan = resolveExecutionPlan({
      request: { ...(session?.kind === "implement" || selected ? withoutRepo : request), ...(ticket ? { ticket } : {}), provider: ANTHROPIC, model: modelLabel, invocationChannel: "cli" },
      teamConfig: team, mode, runtime: "claudecode", deploymentId, deploymentDir: deployDir,
      activityLogPath: paths.activityLogPath, environment, timeoutSeconds: budget.seconds,
      ...(session?.kind === "implement" ? { cwd: session.checkout, builderWriterLease: true as const } : {}),
      ...(selected ? { cwd: selected.evidence.worktreeRoot, ticketWorktreeSelection: selected.evidence } : {}),
      ...(retainedRoot ? { skillsDir: resolve(retainedRoot, "skills/global") } : {}),
    });
    retained?.assertLaunchIdentity({ ...plan, deploymentId });
    if (!plan.rogue_one && !selected && plan.repositoryAdmission.plainInteractive !== true) throw new Error("Deployment not started: CPA supports plain interactive sessions only.");
    if (session?.kind === "implement" && plan.worktreeRoot !== session.checkout) throw new Error("Deployment not started: the planned working directory is not the ticket checkout.");
  } catch (error) { releaseSession(); return failed(request, bounded(error), deploymentId); }

  const trustWarning = claudeTrustWarning(plan.repoRoot);
  if (trustWarning) process.stderr.write(`${trustWarning}\n`);

  const primerPath = resolve(deployDir, "primer.md");
  try {
    const primer = generatePrimer({
      runtime: "claudecode", teamConfig: team, teamInstruction: captureTeamInstruction(team, retained), mode: plan.mode, objective: plan.userObjectiveOverride,
      repository: { repoKey: plan.repoKey, repoRoot: plan.repoRoot, worktreeRoot: plan.worktreeRoot },
      repositoryAdmission: plan.repositoryAdmission, toolReference: adapter.describeTools(), invocationChannel: plan.invocation_channel,
      ticketWorktreeSelection: plan.ticketWorktreeSelection, rogueOne: plan.rogue_one,
      ...(retained && retainedRoot ? { rogueOneConfig: { root: retainedRoot, read: path => retained!.read(path) }, skillsDir: resolve(retainedRoot, "skills/global"),
        resolveFile: path => { retained!.read(path); return resolve(retainedRoot!, path); } } : {}),
      templateVars: { DEPLOY_ID: deploymentId, TEAM_NAME: team.name, TODAY: new Date().toISOString().slice(0, 10), ...(plan.ticket ? { TICKET_ID: plan.ticket } : {}) },
      extraInstructions: deploymentContext(plan, team, deploymentId),
      ...(bareBuilderMode(team.name, mode) ? { builderSession: { mode: bareBuilderMode(team.name, mode)!, ticket: plan.ticket, planReferences: approvedPlanReferences(plan.ticket, builderSession.tickets) } } : {}),
    });
    writeFileSync(primerPath, primer, { encoding: "utf8", mode: 0o600 });
    if (team.instruction && !readFileSync(primerPath).equals(Buffer.from(primer, "utf8"))) throw new Error("Required team primer could not be saved intact");
    if (selected) writeFileSync(resolve(deployDir, TICKET_WORKTREE_SELECTION_FILE), JSON.stringify(selected.evidence), { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) { releaseSession(); return failed(request, bounded(error), deploymentId); }

  const note = (body: string): void => appendActivityEvent(createActivityEvent({ deployId: deploymentId, kind: "text", source: "claudecode", body }), paths.activityLogPath);
  const audit = plan.rogue_one ? rogueOneAuditNotice(plan.invocation_channel ?? "cli", "claudecode") : undefined;
  if (kind.source === "compatibility") (diagnostics?.stderr ?? (line => process.stderr.write(`${line}\n`)))(LEGACY_GENERAL_NOTICE);
  const env: Record<string, string> = { ...(plan.environment as Record<string, string>), [PA_PI_EXECUTION_MODE_ENV]: "foreground",
    ...(session?.kind === "manager" ? { [REPOSITORY_WRITE_GUARD_ENV]: session.guardPath } : {}) };
  const sessionId = adapter.allocateSessionId?.();
  const spawnOptions = {
    primerPath, deployId: deploymentId, model: selection.model, env, sessionId, executionPlan: plan,
    logFile: resolve(deployDir, "cpa.log"), autonomy: process.env[CLAUDE_PERMISSION_MODE_ENV]?.trim() || undefined,
    ...(session?.kind === "manager" ? { additionalDirectories: treehousePoolDirectories(session.repoRoot, builderSession.treehouse) } : {}),
  };

  if (request.dryRun) {
    try { selected?.reread(); retained?.assertCurrent(); }
    catch (error) { return failed(request, bounded(error), deploymentId); }
    const dry = await adapter.spawn({ ...spawnOptions, mode: "dry-run" });
    note(`Dry run: primer written for ${team.name}/${plan.mode} (model ${modelLabel}); Claude Code was not started`);
    if (audit) note(audit);
    const args = dry.metadata?.["args"];
    if (Array.isArray(args)) process.stdout.write(`Would run in ${String(dry.metadata?.["cwd"])}:\n  ${String(dry.metadata?.["binary"])} ${args.map(String).join(" ")}\n`);
    process.stdout.write(`Primer: ${primerPath}\n`);
    return { status: "pending", team: request.team, mode: request.mode ?? null, deploymentId };
  }

  try {
    selected?.reread();
    retained?.assertCurrent();
    if (plan.rogue_one && !selected) {
      // General sessions without explicit selection take no ownership and do not inspect custody.
      assertRepositoryGitIdentity(plan.repoRoot, plan.repositoryGitCommonDir, plan.repositoryGitCommonDir);
      assertRepositoryGitIdentity(plan.worktreeRoot, plan.repositoryGitDir, plan.repositoryGitCommonDir);
    } else {
      withOrdinaryRepositoryStartup(plan, () => undefined);
    }
    if (audit) note(audit);
    clearPiForegroundCompletion(deployDir);
    const startedAt = new Date().toISOString();
    emitStartedEvent({
      deploymentId, startedAt, team: team.name, mode: plan.mode, primer: `deployments/${deploymentId}/primer.md`,
      agents: (mode?.agents ?? team.agents.map(agent => agent.name)), models: { team: modelLabel },
      ticketId: plan.ticket, objective: plan.objective, provider: ANTHROPIC, repo: plan.repositoryCwd, repoRoot: plan.repoRoot,
      worktreeRoot: plan.worktreeRoot, runtime: "claudecode", binary: "cpa", effectiveTimeoutSeconds: plan.timeoutSeconds,
      ...(selected ? { ticketWorktreeSelection: JSON.stringify(selected.evidence), branchState: "materialized" as const,
        branchBaseSha: selected.evidence.baseSha, branchHeadSha: selected.evidence.headSha } : {}),
      invocationChannel: plan.invocation_channel, rogueOne: plan.rogue_one,
      note: retained?.note ?? `cpa-session/v1 runtime-profile:${CLAUDE_CODE_PROFILE_VERSION}${session ? ` bare-builder/${session.kind}` : ""}`,
    });
    env.PA_CONTEXT_STARTED_AT = startedAt;
  } catch (error) { releaseSession(); return failed(request, bounded(error), deploymentId); }
  if (selected || session?.kind === "implement") process.stdout.write(`Ticket checkout: ${plan.worktreeRoot}\n`);
  process.stdout.write(`Deployment: ${deploymentId}\nModel: ${modelLabel} (from ${selection.source})\n`);
  if (sessionId) writeFileSync(resolve(deployDir, adapter.sessionFileName), `${sessionId}\n`, { encoding: "utf8", mode: 0o600 });

  let exitCode = 1, errorMessage: string | undefined, signal: string | undefined;
  try {
    selected?.reread();
    retained?.assertCurrent();
    const result = await adapter.spawn({ ...spawnOptions, mode: "foreground", onPid: pid => emitPidEvent({ deploymentId, team: team.name, pid }) });
    exitCode = result.exitCode; errorMessage = result.errorMessage;
    signal = typeof result.metadata?.["signal"] === "string" ? result.metadata["signal"] as string : undefined;
  } catch (error) { errorMessage = bounded(error); }
  // Finalize on every exit, clean or crashed: free the writer lease (Implement) or a claim the Manager still holds.
  finally { releaseSession(); }
  return finalizeClaudeDeployment({ request, team, deploymentId, deployDir, exitCode, errorMessage, signal });
}

/**
 * Publish exactly one terminal registry event. Same rules as a Pi foreground
 * session: a staged completion wins; a clean exit without one is `partial`;
 * a failed or signalled exit without one is a crash.
 */
export function finalizeClaudeDeployment(input: { request: DeployRequest; team: TeamConfig; deploymentId: string; deployDir: string; exitCode: number; errorMessage?: string; signal?: string }): DeployHookResult {
  const { request, team, deploymentId, deployDir, exitCode } = input;
  const base = { deployment_id: deploymentId, team: team.name, timestamp: new Date().toISOString() };
  const staged = readPiForegroundCompletion(deployDir);
  let event: RegistryEvent;
  if (staged && staged.deploymentId === deploymentId) {
    event = { ...base, event: "completed", status: staged.status, summary: staged.summary ?? `cpa session ${staged.status}`, exit_code: staged.status === "failed" ? 1 : 0,
      ...(staged.logFile ? { log_file: staged.logFile } : {}), ...(staged.rating ? { rating: staged.rating } : {}), ...(staged.fallback ? { fallback: true } : {}) };
  } else if (exitCode === 0 && !input.signal && !input.errorMessage) {
    event = { ...base, event: "completed", status: "partial", summary: TERMINAL_FALLBACK_SUMMARY.replace("PPA", "CPA"), exit_code: 0, fallback: true };
  } else {
    const cause = input.errorMessage ? bounded(input.errorMessage) : input.signal ? `Claude Code was stopped by ${input.signal}` : `Claude Code exited with code ${exitCode}`;
    event = { ...base, event: "crashed", error: cause, exit_code: exitCode || 1 };
  }
  try {
    appendActivityEvent(createActivityEvent({ deployId: deploymentId, kind: event.event === "crashed" ? "error" : "text", source: "claudecode", body: event.event === "crashed" ? event.error ?? "crashed" : `Session finished: ${event.status}` }), getDeployPaths(deploymentId).activityLogPath);
    const hasTerminal = getDeploymentEvents(deploymentId).some(row => row.event === "completed" || row.event === "crashed");
    if (!hasTerminal) reconcileTerminalRegistryEvent(event);
  } catch (error) {
    return failed(request, `Deployment ${deploymentId} ended, but its final status could not be recorded: ${bounded(error)}`, deploymentId);
  }
  if (event.event === "crashed") return failed(request, `Deployment ${deploymentId} did not finish cleanly: ${event.error}. The record is kept; start a new session with cpa deploy to continue.`, deploymentId);
  if (event.status === "failed") return failed(request, `Deployment ${deploymentId} finished with status failed: ${event.summary}`, deploymentId);
  return { status: "success", team: request.team, mode: request.mode ?? null, deploymentId };
}
