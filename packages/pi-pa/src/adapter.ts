import { randomUUID } from "node:crypto";
import { readSession } from "./session-owner.js";
import { clearTrackedChannels, assertRepositoryIsolationIngressAvailable, assertRepositoryIsolationResumeAvailable, queryReadonlyOrdinaryResume, RepositoryIsolationUnavailableError } from "@pa-platform/pa-core";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { PiStartupPresentation, validPiStartupContext, type PiStartupContext } from "./startup-diagnostics.js";
import { spawn as spawnPty, type IPty } from "node-pty";
import { hasModeResources, TEMPLATE_TOOL_REFERENCE, appendActivityEvent, createActivityEvent, formatBoundedFiveFieldDiagnostic, getDeployPaths, parseTimestamp, type ActivityEvent, type HookConfig, type RepositoryBorrowerHandoff, type RepositoryLeaseHandoff, type ResumeOpts, type RuntimeAdapter, type SpawnOpts, type SpawnResult, type ToolReference } from "@pa-platform/pa-core";
import { auditPiValueFromEnvironment, environmentSecrets, PiRedactionAudit, StreamingPiRedactionAuditor } from "./diagnostics.js";
import { clearPiTerminalStatus, readPiTerminalStatus } from "./terminal-status.js";
import { axiRuntimeEnvironment } from "./axi-policy.js";
import { browserLifecycleEnvironment, cleanupManagedBrowser } from "./axi-browser.js";
import { normalizePiRuntimeConfig } from "./runtime-normalization.js";
import { recordPiReadonlyRoleProcessIdentity } from "./process-identity.js";
import { createRuntimeStartGate } from "./runtime-start-gate.js";
import type { BuilderPhaseDispatchGate } from "./builder-phase-attempt.js";
import { managerDiagnostic, protectedPiUnavailable, selectsBuilderManager } from "./builder-manager.js";
import { recordCapabilityLaunch, type StartupLaunch } from "./builder-manager-startup.js";
import { cleanupPiPromptArgs, PiPromptCleanupError, piPromptCleanupDiagnostic, piPromptDiagnostic, preparePiPrompt, readPiPrimer } from "./prompt-transport.js";
import { prepareForegroundHerdrRelay, herdrExitCleanupMessage, type HerdrExitCleanup, type HerdrChildDeathEvidence, type HerdrExitCleanupResult } from "./herdr-exit-cleanup.js";
import { awaitSelectedPiChild, resolveSelectedPiLaunch, selectedPiEnvironment, selectedPiLaunchError, SELECTED_GATE_CLOSED, SELECTED_JOURNAL_ARGUMENT } from "./selected-pi-launch.js";
import type { PiLaunchLifecycle } from "@pa-platform/pa-core";
import { assertSelectedPiResumeHost, recordSelectedPiLaunch, selectedPiResumeDiagnostic } from "./selected-pi-resume.js";
import { PI_REGISTRY_ADDON_ENV, piRegistryEnvironment, probePiNativeRegistryAddon, type PiNativeHostEvidence } from "./native-host.js";
import {
  PI_VALIDATION_HANDOFF_FILE,
  parsePiProtectedValidationLaunch,
  piReviewerValidationPrompt,
  writePiProtectedValidationLaunch,
  type PiProtectedValidationLaunch,
  type PiReviewerValidationContext,
} from "./validation-supervisor.js";

const MAX_BODY = 500;
const MAX_STDERR = 2000;
const MAX_CAPTURE = 8000;
export const PI_VERSION_TIMEOUT_MS = 15_000;
const TERM_GRACE = 250;
const MAX_CARRY = 256 * 1024;
const PROCESS_TREE_TIMEOUT = 4900;
const PROCESS_TREE_POLL = 25;
const FOREGROUND_EXIT_STATUS_GRACE_MS = 250;
const FOREGROUND_DOUBLE_INTERRUPT_MS = 5_000;
const BACKGROUND_READINESS_TIMEOUT_MS = 4_000;
const BACKGROUND_READINESS_POLL_MS = 25;
const MAX_BACKGROUND_CONFIG_BYTES = 64 * 1024;
export const PI_SUPERVISOR_FILE = "pi-supervisor.json";
export const PI_BACKGROUND_CONFIG_FILE = "pi-background.json";
export const PI_REPOSITORY_HANDOFF_FILE = "pi-repository-handoff.json";
/** Legacy capability key scrubbed at every process boundary. New launches never set it. */
export const PI_PARENT_LEASE_CAPABILITY_ENV = "PA_PI_PARENT_LEASE_TOKEN";
export interface PiCommandResult { status: number | null; stdout: string; stderr: string; spawnError?: Error; metadata?: Record<string, unknown> }
/** @deprecated Background completion is owned by the persistent runner. */
export interface PiSupervisionHandle { completion: Promise<PiCommandResult>; pid?: number }
type PiRepositoryLeaseHandoff = RepositoryLeaseHandoff & Required<Pick<RepositoryLeaseHandoff, "repositoryGitDir" | "repositoryGitCommonDir">>;
type PiRepositoryBorrowerHandoff = RepositoryBorrowerHandoff & Required<Pick<RepositoryBorrowerHandoff, "repositoryGitDir" | "repositoryGitCommonDir">>;

export interface PiRegistryCorrelation {
  parent_deployment_id?: string;
  builder_authority: "orchestrator" | "parented-implement" | "standalone-implement";
  treehouse_path: string;
  treehouse_lease_id: string;
  treehouse_lease_holder: string;
  branch_state: "materialized";
  /** Absent only when a legacy materialized linked branch has no historical base evidence. */
  branch_base_sha?: string;
  branch_head_sha: string;
  ticket_slot_id: string;
  repository_permit: 1 | 2 | 3 | 4;
}

export interface PiBackgroundConfig {
  schemaVersion: 1;
  ownershipToken: string;
  deploymentId: string;
  team: string;
  mode?: string;
  environment?: NodeJS.ProcessEnv;
  modeCapabilityBinding?: import("@pa-platform/pa-core").ModeCapabilityBinding;
  cwd: string;
  repoKey?: string;
  repoRoot?: string;
  worktreeRoot?: string;
  repositorySlot?: "orchestrator" | "implement";
  ticketId?: string;
  primerPath: string;
  logFile: string;
  sessionId: string;
  startup?: PiStartupContext;
  model?: string;
  provider?: string;
  managed: boolean;
  skills: string[];
  trustedExtension?: string;
  timeoutMs?: number;
  repositoryHandoffPath?: string;
  validationHandoffPath?: string;
  registryEvidence?: PiRegistryCorrelation;
  /** In-memory only after the runner consumes the separate protected handoff. */
  repositoryLease?: PiRepositoryLeaseHandoff;
  repositoryBorrower?: PiRepositoryBorrowerHandoff;
}

export interface PiRepositoryHandoff {
  schemaVersion: 1;
  deploymentId: string;
  repositoryLease?: NonNullable<PiBackgroundConfig["repositoryLease"]>;
  repositoryBorrower?: NonNullable<PiBackgroundConfig["repositoryBorrower"]>;
}
export interface PiSupervisorOwnership {
  schemaVersion: 1;
  deploymentId: string;
  ownershipToken: string;
  state: "starting" | "active" | "finalizing" | "finalized" | "failed";
  ready: boolean;
  supervisorPid: number;
  childPid?: number;
  updatedAt: string;
  finalizationDeadlineMs: number;
  terminalEvent?: "completed" | "crashed";
  terminalStatus?: "success" | "failed";
  /** Absence preserves legacy evidence; false retains unverified input/process cleanup. */
  cleanupVerified?: false;
  admissionRejected?: "repository-isolation";
  error?: string;
}
export interface PiToolProtocolOutcome {
  callId: string;
  toolName: string;
  arguments?: unknown;
  status: "executed" | "malformed" | "incomplete" | "execution-mismatch";
  executionStarts: number;
  executionEnds: number;
}
export interface PiAdapterOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  runCommand?: (args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => PiCommandResult | Promise<PiCommandResult>;
  versionProbe?: () => string | Promise<string>;
  nativeRegistryProbe?: () => PiNativeHostEvidence | undefined | Promise<PiNativeHostEvidence | undefined>;
  versionTimeoutMs?: number;
  /** Trusted constructor-only test seam; production IDs come from native crypto, never model/config/environment input. */
  sessionIdFactory?: () => string;
  secretValues?: string[];
  supervision?: PiSupervisionOptions;
  /** Trusted launcher-only validation handoff; never serialized into the public background config. */
  protectedValidationLaunch?: PiProtectedValidationLaunch;
}

export interface PiSupervisionOptions {
  spawnProcess?: typeof spawn;
  now?: () => number;
  /** Monotonic interval clock used for foreground interrupt sequencing. */
  interruptNow?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
  processGroupGone?: (pid: number) => boolean;
  /** Return false only when the PTY child is known to have exited. */
  processExists?: (pid: number) => boolean;
  persistLine?: (line: string, path: string, deployId: string, secrets: string[]) => void;
  writeLog?: typeof writeFileSync;
  appendLog?: typeof appendFileSync;
  setTimeout?: (callback: () => void, milliseconds: number) => NodeJS.Timeout;
  clearTimeout?: (timeout: NodeJS.Timeout) => void;
  spawnPty?: (file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string | undefined> }) => IPty;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  columns?: number;
  rows?: number;
  launchBackgroundRunner?: (runnerPath: string, configPath: string, options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;
  readBackgroundOwnership?: (path: string) => PiSupervisorOwnership | undefined;
  readinessNow?: () => number;
  readinessSleep?: (milliseconds: number) => Promise<void>;
  readinessTimeoutMs?: number;
  onSpawn?: (pid: number) => void;
  shutdownSignal?: AbortSignal;
}

// In-process proof only. Neither adapter metadata nor a terminal/status file
// can opt a caller into a foreground release question.
const foregroundQuit = new WeakSet<object>();
export function observedPiForegroundQuit(result: SpawnResult): boolean { return foregroundQuit.has(result); }

export class PiAdapter implements RuntimeAdapter {
  readonly name = "pi" as const;
  readonly defaultModel = "";
  readonly sessionFileName = "session-id-pi.txt";
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly runCommand?: PiAdapterOptions["runCommand"];
  private readonly versionProbe: () => string | Promise<string>;
  private readonly nativeRegistryProbe: () => PiNativeHostEvidence | undefined | Promise<PiNativeHostEvidence | undefined>;
  private readonly versionTimeoutMs: number;
  private preflightPromise?: Promise<void>;
  private runtimeVersion = "";
  private readonly sessionIdFactory: () => string;
  // In-process launcher reservations only, not atomic reservations in Pi's native session store.
  private readonly freshSessionIds = new Map<string, "reserved" | "consumed">();
  private readonly secretValues: string[];
  private readonly supervision: PiSupervisionOptions;
  private readonly protectedValidationLaunches = new Map<string, PiProtectedValidationLaunch>();
  private readonly capabilityConfigurations = new Map<string, Pick<StartupLaunch, "route" | "configSource" | "configSelectionSha256">>();
  noteCapabilityConfiguration(deploymentId: string, configuration: Pick<StartupLaunch, "route" | "configSource" | "configSelectionSha256">): void {
    this.capabilityConfigurations.set(deploymentId, configuration);
  }
  private readonly builderManagerLaunches = new Set<string>();
  registerBuilderManagerLaunch(deploymentId: string): void {
    if (this.builderManagerLaunches.has(deploymentId)) throw new Error(managerDiagnostic("launch"));
    this.builderManagerLaunches.add(deploymentId);
  }
  private readonly builderPhaseDispatches = new Map<string, BuilderPhaseDispatchGate | "consumed">();

  /** Protected launcher only. A phase never uses fallback or injected Pi. */
  registerBuilderPhaseDispatch(gate: BuilderPhaseDispatchGate): void {
    if (this.builderPhaseDispatches.has(gate.deploymentId)) throw new Error("duplicate native phase dispatch boundary");
    this.builderPhaseDispatches.set(gate.deploymentId, gate);
  }
  private readonly launchBoundaries = new Map<string, Pick<PiLaunchLifecycle, "attempting"> & Partial<Pick<PiLaunchLifecycle, "bindSelectedGate">>>();

  /** Native launcher closure only, never an environment or model parameter. */
  registerLaunchBoundary(deploymentId: string, owner: PiLaunchLifecycle | (() => void)): void {
    if (this.launchBoundaries.has(deploymentId)) throw new Error("duplicate native launch boundary");
    this.launchBoundaries.set(deploymentId, typeof owner === "function" ? { attempting: owner } : owner);
  }

  constructor(options: PiAdapterOptions = {}) {
    this.cwd = options.cwd ?? process.cwd(); this.env = withoutParentLeaseCapability(options.env ?? process.env);
    this.runCommand = options.runCommand;
    this.versionTimeoutMs = options.versionTimeoutMs ?? PI_VERSION_TIMEOUT_MS;
    this.versionProbe = options.versionProbe ?? (() => probePiVersion(this.cwd, this.env, this.versionTimeoutMs));
    this.nativeRegistryProbe = options.nativeRegistryProbe ?? (() => probeNativeRegistryFromCurrentBuild(this.env, this.secretValues));
    this.sessionIdFactory = options.sessionIdFactory ?? randomUUID;
    this.secretValues = [...(options.secretValues ?? [])];
    this.supervision = options.supervision ?? {};
    if (options.protectedValidationLaunch) this.registerProtectedValidationLaunch(options.protectedValidationLaunch);
  }

  registerProtectedValidationLaunch(input: PiProtectedValidationLaunch): void {
    const launch = parsePiProtectedValidationLaunch(input);
    if (this.protectedValidationLaunches.has(launch.deploymentId)) {
      throw new Error("Pi protected validation launch is duplicated for this deployment");
    }
    this.protectedValidationLaunches.set(launch.deploymentId, launch);
  }

  spawn(opts: SpawnOpts): Promise<SpawnResult> { return this.run(opts); }
  resume(opts: ResumeOpts): Promise<SpawnResult> { return this.run(opts, opts.sessionId, opts.resumedFromDeploymentId); }
  extractActivity(deployDir: string): ActivityEvent[] {
    const path = resolve(deployDir, "pi-output.jsonl"); if (!existsSync(path)) return [];
    const projector = new PiActivityProjector(basename(deployDir), this.secretValues);
    return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((line) => projector.observeLine(line));
  }
  installHooks(_targetDir: string, _config: HookConfig): void {}
  describeTools(): ToolReference {
    const prerequisite = "Install Pi and make pi available on PATH before launching a session.";
    return { runtime: "pi", markdown: `Runtime: Pi via \`ppa\`. Use \`ppa\` for PA deployments. ${prerequisite}\n${TEMPLATE_TOOL_REFERENCE}` };
  }

  async preflight(): Promise<void> {
    if (!this.preflightPromise) {
      const probe = (async () => {
        // The installed Pi version and native-host addon are independent process
        // validations. Start both before awaiting either so their cold startup
        // costs overlap, while retaining deterministic version-first failures.
        let versionResultPromise: Promise<string>;
        try { versionResultPromise = bounded(this.versionProbe(), this.versionTimeoutMs, `Pi version probe timed out after ${this.versionTimeoutMs}ms.`); }
        catch (error) { versionResultPromise = Promise.reject(error); }
        let nativeResultPromise: Promise<PiNativeHostEvidence | undefined>;
        try { nativeResultPromise = bounded(this.nativeRegistryProbe(), this.versionTimeoutMs, `native-load: Pi registry addon probe timed out after ${this.versionTimeoutMs}ms.`); }
        catch (error) { nativeResultPromise = Promise.reject(error); }
        const [versionResult, nativeResult] = await Promise.allSettled([versionResultPromise, nativeResultPromise]);
        if (versionResult.status === "rejected") throw versionResult.reason;
        if (!meetsMinimum(versionResult.value)) throw new Error(`Pi version must be 0.84.4 or later; detected '${versionResult.value || "unknown"}'.`);
        if (nativeResult.status === "rejected") throw nativeResult.reason;
        this.runtimeVersion = versionResult.value.length <= 128 ? versionResult.value : "unknown";
      })();
      this.preflightPromise = probe;
      void probe.catch(() => { if (this.preflightPromise === probe) this.preflightPromise = undefined; });
    }
    return this.preflightPromise;
  }

  allocateSessionId(): string {
    const id = this.sessionIdFactory();
    if (typeof id !== "string" || !id || this.freshSessionIds.has(id)) throw new RepositoryIsolationUnavailableError();
    this.freshSessionIds.set(id, "reserved");
    return id;
  }
  private async run(opts: SpawnOpts, resumeId?: string, resumedFromDeploymentId?: string): Promise<SpawnResult> {
    const capabilityConfiguration = this.capabilityConfigurations.get(opts.deployId);
    this.capabilityConfigurations.delete(opts.deployId);
    const launchBoundary = this.launchBoundaries.get(opts.deployId);
    this.launchBoundaries.delete(opts.deployId);
    const phaseDispatch = this.builderPhaseDispatches.get(opts.deployId);
    if (phaseDispatch === "consumed") return failure(selectedPiLaunchError("startup").message);
    if (phaseDispatch) this.builderPhaseDispatches.set(opts.deployId, "consumed");
    const plan = opts.executionPlan;
    const env = withoutParentLeaseCapability({ ...this.env, ...opts.env });
    delete env["PA_TRACK_ONLY"];
    clearTrackedChannels(env);
    const managerRegistered = this.builderManagerLaunches.delete(opts.deployId);
    // A bare (plain interactive) builder/manager is an ordinary session, not the native Manager host route.
    const bareSession = plan?.repositoryAdmission?.plainInteractive === true;
    const manager = !bareSession && (managerRegistered || selectsBuilderManager(plan?.team, plan?.mode) || [this.env, opts.env, env].some(value => selectsBuilderManager(value?.PA_TEAM, value?.PA_MODE)));
    let id: string;
    // Every identity source is restrictive: an environment overlay cannot erase
    // a protected immutable plan, and a direct/legacy resume needs native scope.
    // No probe, prompt snapshot, runtime process or output file precedes this.
    try {
      const selection = assertRepositoryIsolationIngressAvailable([this.env, opts.env, env], plan, opts.mode === "foreground", managerRegistered);
      if (resumeId !== undefined) {
        if (!resumedFromDeploymentId) throw new RepositoryIsolationUnavailableError();
        assertRepositoryIsolationResumeAvailable(resumedFromDeploymentId, "pi", selection);
        if (selection.instructionOnly) {
          const prior = queryReadonlyOrdinaryResume(resumedFromDeploymentId);
          if (prior.repo_root !== plan!.repoRoot || prior.worktree_root !== plan!.worktreeRoot || prior.repo !== plan!.repositoryCwd
            || (prior.ticket_id || undefined) !== plan!.ticket) throw new RepositoryIsolationUnavailableError();
        }
        if (!resumeId || readSession(resumedFromDeploymentId, this.sessionFileName) !== resumeId) throw new RepositoryIsolationUnavailableError();
        id = resumeId;
      } else {
        // Pi's --session-id also opens existing sessions. Caller-supplied IDs are
        // not evidence of freshness; only this launcher's unspent IDs may spawn.
        id = opts.sessionId ?? this.allocateSessionId();
        if (this.freshSessionIds.get(id) !== "reserved") throw new RepositoryIsolationUnavailableError();
        this.freshSessionIds.set(id, "consumed");
      }
    } catch (error) { return failure(manager ? managerDiagnostic("launch") : error instanceof RepositoryIsolationUnavailableError ? error.message : new RepositoryIsolationUnavailableError().message); }
    let selectedHost;
    try {
      selectedHost = resolveSelectedPiLaunch();
      if (manager && managerRegistered && !selectedHost) return failure(protectedPiUnavailable("manager"));
      if (manager && (!managerRegistered || launchBoundary || !opts.beforeRuntimeStart || !opts.onPid || this.runCommand || this.supervision.spawnPty
        || resumeId !== undefined || opts.mode !== "foreground" || opts.repositoryLease || opts.repositoryBorrower || phaseDispatch
        || plan?.team !== "builder" || plan.mode !== "manager" || plan.rogue_one || plan.treehouse || plan.reviewCheckout || plan.ticketWorktreeSelection
        || plan.repositoryAdmission.ownershipIntent !== "none" || plan.repositoryKind !== "primary" || !plan.ticket || plan.trustedExtension
        || env.PA_TEAM !== "builder" || env.PA_MODE !== "manager" || env.PA_PI_EXECUTION_MODE !== "foreground")) return failure(managerDiagnostic("launch"));
      if (phaseDispatch && !selectedHost) return failure(protectedPiUnavailable("phase"));
      if (phaseDispatch && (launchBoundary || resumeId !== undefined || opts.mode !== "foreground"
        || this.runCommand || this.supervision.spawnPty || !opts.beforeRuntimeStart || !opts.onPid || opts.repositoryBorrower
        || plan?.team !== "builder" || plan.mode !== "implement" || plan.repoRoot !== phaseDispatch.repoRoot
        || plan.repositoryCwd !== phaseDispatch.worktreeRoot || plan.worktreeRoot !== phaseDispatch.worktreeRoot || plan.ticket !== phaseDispatch.ticket)) {
        return failure(selectedPiLaunchError("startup").message);
      }
      if (resumeId && resumedFromDeploymentId) assertSelectedPiResumeHost(resumedFromDeploymentId, resumeId, dirname(dirname(opts.primerPath)));
      else if (resumeId && selectedHost) return failure(selectedPiResumeDiagnostic());
    } catch (error) { return failure(error instanceof Error ? error.message : "Pi host contract is unavailable."); }
    // Shared Lavish ownership only; selection is resolved by pa-core from the
    // installed closure, not PATH or Pi-specific Treehouse capabilities.
    env["PA_ARTIFACT_ADAPTER"] = "pi";
    env["PA_ARTIFACT_OWNER_PID"] = opts.mode === "background" ? "background" : String(process.pid);
    if (plan?.reviewCheckout) {
      delete env["PA_TICKET_SLOT"];
      delete env["PA_REPOSITORY_PERMIT"];
    }
    const protectedValidationLaunch = this.protectedValidationLaunches.get(opts.deployId);
    this.protectedValidationLaunches.delete(opts.deployId);
    const protectedAuthority = [
      opts.repositoryLease?.ownershipToken,
      opts.repositoryBorrower?.borrowerToken,
      protectedValidationLaunch?.review.authorizationId,
      protectedValidationLaunch?.reservation?.reservationToken,
    ].filter((value): value is string => Boolean(value));
    const secrets = environmentSecrets(env, [...this.secretValues, ...protectedAuthority]);
    const audit = new PiRedactionAudit(opts.deployId, dirname(opts.primerPath));
    try {
      assertPiExecutionRootAgreement(plan, opts.env);
      Object.assign(env, axiRuntimeEnvironment(env));
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result = failure(message);
      audit.observe("adapter-diagnostic", message, secrets);
      return result;
    }
    try { await this.preflight(); } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result = failure(message);
      audit.observe("native-host-diagnostic", message, secrets);
      return result;
    }
    finally { this.preflightPromise = undefined; }
    if (selectedHost) {
      try { recordSelectedPiLaunch(opts.deployId, id, selectedHost, dirname(opts.primerPath)); }
      catch (error) { return failure(error instanceof Error ? error.message : "Pi selected-host launch evidence is unavailable."); }
    }
    const interactive = opts.mode === "foreground";
    const startup: PiStartupContext = { fresh: resumeId === undefined, version: this.runtimeVersion };
    const normalized = normalizePiRuntimeConfig(opts.env?.["PA_PROVIDER"], opts.model);
    const args = interactive ? ["--session-id", id] : ["--print", "--mode", "json", "--session-id", id];
    if (normalized.model) args.push("--model", normalized.model);
    if (normalized.provider) args.push("--provider", normalized.provider);
    const cwd = plan?.repositoryCwd ?? this.cwd;
    if (plan) {
      // Managed sessions load only selected skills, but retain extension discovery.
      // Protected review keeps its explicit-only extension boundary.
      args.push("--no-skills");
      if (plan.reviewCheckout || protectedValidationLaunch) args.push("--no-extensions");
      // V2/V3 resources are already hash-bound. Never reopen mutable skill
      // paths or promote reference-only methods through Pi's native loader.
      if (!phaseDispatch && !hasModeResources(plan.modeCapabilityBinding)) {
        for (const skill of plan.skills) args.push("--skill", skill.path);
      }
      if (plan.trustedExtension) args.push("--extension", plan.trustedExtension);
    }
    if (manager) {
      // Same ordinary Pi settings and extension discovery as foreground
      // Rogue-One. The marker adds the native Manager owner, not a sandbox.
      args.unshift("--pa-builder-manager");
      args.push("--extension", resolve(dirname(fileURLToPath(import.meta.url)), "pi-extension/index.js"));
    }
    if (phaseDispatch) {
      if (plan?.trustedExtension || env.PA_PI_EXECUTION_MODE !== "foreground" || env.PA_TEAM !== "builder" || env.PA_MODE !== "implement"
        || env.PA_REPO !== phaseDispatch.worktreeRoot || env.PA_WORKTREE_ROOT !== phaseDispatch.worktreeRoot || env.PA_TICKET_ID !== phaseDispatch.ticket
        || dirname(opts.primerPath) !== getDeployPaths(opts.deployId).deployDir) return failure(selectedPiLaunchError("startup").message);
      // Explicit worker only: profile extensions, skills, shell tools and MCP
      // do not receive the phase permit. Ordinary Implement is unaffected.
      args.unshift("--pa-builder-phase-worker");
      args.push("--no-tools", "--no-extensions", "--no-mcp", "--no-context-files", "--no-prompt-templates", "--no-approve",
        "--extension", resolve(dirname(fileURLToPath(import.meta.url)), "pi-extension/index.js"));
    }
    const capabilityRoute = manager ? "builder-manager" : plan?.rogue_one ? "rogue-one"
      : !phaseDispatch && plan?.team === "builder" && plan.mode === "implement" ? "builder-implement" : undefined;
    if (selectedHost && interactive && !resumeId && capabilityConfiguration && capabilityConfiguration.route === capabilityRoute
      && dirname(opts.primerPath) === getDeployPaths(opts.deployId).deployDir) {
      try {
        const ppaVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
        const storeId = (path: string) => /^\/nix\/store\/([a-z0-9]{32})-/.exec(path)?.[1] ?? "";
        recordCapabilityLaunch(opts.deployId, { ...capabilityConfiguration, ppaVersion, piVersion: selectedHost.piVersion,
          ppaBuild: storeId(selectedHost.entryFile), piBuild: storeId(selectedHost.packageRoot),
          toolDefault: "pi-settings",
          omissions: ["ambient-skills"],
          selectedNativeSkills: !plan || hasModeResources(plan.modeCapabilityBinding) ? [] : plan.skills.map(skill => skill.name),
          excludedTools: [], // This adapter passes no raw Pi tool exclusion arguments.
        });
      } catch { /* Optional attempt evidence; does not change launch or guard behavior. */ }
    }
    const piEnv = piRegistryEnvironment(env);
    if (interactive) clearPiTerminalStatus(dirname(opts.primerPath));
    if (protectedValidationLaunch && (interactive || opts.mode !== "background" || this.runCommand)) {
      const message = "protected Pi validation requires the production background supervisor";
      audit.observe("adapter-diagnostic", message, secrets);
      return failure(message);
    }
    if (opts.beforeRuntimeStart && (this.runCommand || !interactive)) return failure("native runtime-start gate requires the foreground production adapter");
    // Background owns its snapshot in the persistent runner, not this launcher.
    if (opts.mode !== "background" || this.runCommand) {
      try { args.push(preparePiPrompt(opts.primerPath)); }
      catch (error) { return error instanceof PiPromptCleanupError
        ? { ...failure(piPromptCleanupDiagnostic()), metadata: { cleanupVerified: false } }
        : failure(piPromptDiagnostic()); }
    }
    const result = this.runCommand
      ? await finishPiPromptLifecycle(Promise.resolve().then(() => { launchBoundary?.attempting(); return this.runCommand!(args, { cwd, env: piEnv }); }), args, dirname(opts.primerPath))
      : interactive
        ? await runPiForeground(args, cwd, piEnv, opts, id, secrets, this.supervision, startup, launchBoundary, phaseDispatch, manager)
        : opts.mode === "background"
          ? await launchPiBackgroundRunner({ cwd, env, opts, id, model: normalized.model, provider: normalized.provider, secrets, supervision: this.supervision, protectedValidationLaunch, startup })
          : await runPiManagedProcess(args, cwd, piEnv, opts, id, secrets, this.supervision, startup);
    if (this.runCommand && !interactive) {
      result.metadata = { ...(result.metadata ?? {}), ...persistOutput(opts, result.stdout, result.stderr, secrets, audit) };
    }
    const report = (value: SpawnResult): SpawnResult => {
      if (foregroundQuit.has(result)) foregroundQuit.add(value);
      return value;
    };
    const cleanupUnverified = result.metadata?.["cleanupVerified"] === false;
    if (result.status !== 0 || result.spawnError || cleanupUnverified) {
      const exitCode = result.status === 0 ? 1 : result.status ?? 1;
      const message = tail(result.stderr || result.spawnError?.message || (cleanupUnverified ? "Pi cleanup failed: PTY child exit was not verified" : `pi exited with code ${exitCode}`), MAX_STDERR);
      const failureResult = { sessionId: id, exitCode, logFile: opts.logFile, errorMessage: message, metadata: { ...(result.metadata ?? {}), sessionId: id } };
      audit.observe("adapter-diagnostic", message, secrets);
      return report(failureResult);
    }
    const terminalError = typeof result.metadata?.["terminalError"] === "string" ? result.metadata["terminalError"] : undefined;
    if (terminalError) {
      const failureResult = { sessionId: id, exitCode: 1, logFile: opts.logFile, errorMessage: terminalError, metadata: { ...(result.metadata ?? {}), sessionId: id } };
      audit.observe("adapter-diagnostic", terminalError, secrets);
      return report(failureResult);
    }
    return report({ sessionId: id, exitCode: 0, logFile: opts.logFile, metadata: { ...(result.metadata ?? {}), sessionId: id } });
  }
}

export function assertPiExecutionRootAgreement(plan: SpawnOpts["executionPlan"], env: Record<string, string> | undefined): void {
  if (!plan) return;
  const plannedEnvironment = plan.environment ?? {};
  if (plan.repoRoot === undefined && plan.worktreeRoot === undefined
    && plannedEnvironment.PA_REPO === undefined && plannedEnvironment.PA_WORKTREE_ROOT === undefined && plannedEnvironment.PA_REPO_ROOT === undefined
    && env?.["PA_REPO"] === undefined && env?.["PA_WORKTREE_ROOT"] === undefined && env?.["PA_REPO_ROOT"] === undefined) return;
  const roots = [plan.repoRoot, plan.worktreeRoot, plan.repositoryCwd];
  if (roots.some((root) => !root || resolve(root) !== root) || plan.repositoryCwd !== plan.worktreeRoot) {
    throw new Error(piExecutionRootDiagnostic(
      plan.treehouse ? "Treehouse runtime repository identity" : "Pi execution root agreement",
      plan.treehouse
        ? "the immutable execution plan does not identify one exact absolute Treehouse worktree"
        : "the immutable execution plan repositoryCwd must equal its exact absolute worktreeRoot",
      Boolean(plan.treehouse),
    ));
  }
  const plannedExecutionRoots = [plannedEnvironment.PA_REPO, plannedEnvironment.PA_WORKTREE_ROOT];
  const runtimeExecutionRoots = [env?.["PA_REPO"], env?.["PA_WORKTREE_ROOT"]];
  const executionRootsAgree = [...plannedExecutionRoots, ...runtimeExecutionRoots]
    .every((root) => root === undefined || root === plan.worktreeRoot);
  const canonicalRootsAgree = [plannedEnvironment.PA_REPO_ROOT, env?.["PA_REPO_ROOT"]]
    .every((root) => root === undefined || root === plan.repoRoot);
  if (plan.treehouse) {
    const exact = plan.treehouse.path === plan.worktreeRoot
      && plannedExecutionRoots.every((root) => root === plan.worktreeRoot)
      && runtimeExecutionRoots.every((root) => root === plan.worktreeRoot)
      && canonicalRootsAgree;
    if (!exact) throw new Error(piExecutionRootDiagnostic(
      "Treehouse runtime repository identity",
      "canonical repository evidence, PA_REPO, PA_WORKTREE_ROOT, repositoryCwd, and authenticated Treehouse path do not agree in their respective identity domains",
      true,
    ));
    return;
  }
  if (!executionRootsAgree || !canonicalRootsAgree) {
    throw new Error(piExecutionRootDiagnostic(
      "Pi execution root agreement",
      "canonical repository evidence or execution-root environment evidence does not match the immutable execution plan",
      false,
    ));
  }
}

function piExecutionRootDiagnostic(condition: string, reason: string, treehouse: boolean): string {
  return formatBoundedFiveFieldDiagnostic({
    condition,
    source: "immutable Pi execution plan and protected process environment",
    reason,
    correction: treehouse
      ? "preserve the checkout, lease, branch, slot, and permit; reconcile canonical identity separately from all authenticated worktree execution paths"
      : "reconcile canonical repository identity separately from repositoryCwd, PA_REPO, and PA_WORKTREE_ROOT before Pi preflight",
    resumeAction: "launch a fresh managed PPA session only after the exact identity-domain evidence agrees; no runtime was started",
  });
}

function probeNativeRegistryFromCurrentBuild(env: NodeJS.ProcessEnv, secretValues: string[]): PiNativeHostEvidence | undefined {
  // Source tests execute adapter.ts through tsx while the host smoke must run as
  // plain JavaScript under Pi's Node. The approved verification builds dist
  // first, so use that exact compiled probe instead of a nonexistent source JS
  // sibling. Keep this boundary synchronous like the installed probe so fixture
  // child events cannot race ahead of adapter process attachment.
  if (fileURLToPath(import.meta.url).endsWith(".ts")) {
    if (!env[PI_REGISTRY_ADDON_ENV]?.trim()) return probePiNativeRegistryAddon(env, secretValues);
    const compiledProbeUrl = new URL("../dist/native-host.js", import.meta.url);
    if (existsSync(fileURLToPath(compiledProbeUrl))) {
      const runner = 'let body=""; for await (const chunk of process.stdin) body += chunk; const secrets=JSON.parse(body); const module=await import(process.argv[1]); const evidence=module.probePiNativeRegistryAddon(process.env, secrets); process.stdout.write(JSON.stringify(evidence ?? null));';
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", runner, compiledProbeUrl.href], {
        encoding: "utf8",
        env: sourcePiHostEnvironment(env),
        input: JSON.stringify(secretValues),
        timeout: PI_VERSION_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
      });
      if (result.status !== 0) {
        throw sourceNativeProbeError(result.stderr || result.error?.message || result.stdout || "source Pi host probe failed", env, secretValues);
      }
      return parseSourcePiHostEvidence(result.stdout);
    }
  }
  return probePiNativeRegistryAddon(env, secretValues);
}

function sourcePiHostEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const packageRootUrl = new URL("../", import.meta.url);
  const generatedPackagePath = fileURLToPath(new URL("dist/pi-pa-package.json", packageRootUrl));
  if (!existsSync(generatedPackagePath)) return env;
  const generatedPackage = JSON.parse(readFileSync(generatedPackagePath, "utf8")) as unknown;
  if (!generatedPackage || typeof generatedPackage !== "object" || Array.isArray(generatedPackage)) {
    throw new Error("native-load: generated Pi package metadata is malformed");
  }
  const imports = (generatedPackage as Record<string, unknown>)["imports"];
  if (!imports || typeof imports !== "object" || Array.isArray(imports)) {
    throw new Error("native-load: generated Pi package imports are malformed");
  }
  const aliases: Record<string, string> = {};
  for (const [specifier, target] of Object.entries(imports)) {
    if (!specifier.startsWith("#pi-pa-") || typeof target !== "string" || !target.startsWith("./dist/pi-extension/vendor/")) {
      throw new Error("native-load: generated Pi package import is malformed");
    }
    aliases[specifier] = new URL(target, packageRootUrl).href;
  }
  if (Object.keys(aliases).length === 0) return env;
  const hookSource = `import { registerHooks } from "node:module"; const aliases=${JSON.stringify(aliases)}; registerHooks({ resolve(specifier, context, nextResolve) { const url=aliases[specifier]; return url ? { url, shortCircuit: true } : nextResolve(specifier, context); } });`;
  const hookUrl = `data:text/javascript,${encodeURIComponent(hookSource)}`;
  const existingOptions = env["NODE_OPTIONS"]?.trim();
  return { ...env, NODE_OPTIONS: `${existingOptions ? `${existingOptions} ` : ""}--import=${hookUrl}` };
}

function parseSourcePiHostEvidence(output: string): PiNativeHostEvidence | undefined {
  let value: unknown;
  try { value = JSON.parse(output); }
  catch { throw new Error("native-load: source Pi host returned malformed addon evidence"); }
  if (value === null) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("native-load: source Pi host returned malformed addon evidence");
  const evidence = value as Record<string, unknown>;
  if (typeof evidence["nodePath"] !== "string" || typeof evidence["node"] !== "string" || typeof evidence["modules"] !== "string" || typeof evidence["v8"] !== "string" || typeof evidence["addonPath"] !== "string" || evidence["registryQuery"] !== "PRAGMA user_version" || evidence["close"] !== "explicit") {
    throw new Error("native-load: source Pi host returned malformed addon evidence");
  }
  return evidence as unknown as PiNativeHostEvidence;
}

function sourceNativeProbeError(message: string, env: NodeJS.ProcessEnv, secretValues: string[]): Error {
  const diagnostic = `native-load: ${message.replace(/^native-load:\s*/, "")}`;
  const bounded = diagnostic.length > MAX_STDERR ? `${diagnostic.slice(0, MAX_STDERR - 3)}...` : diagnostic;
  const error = new Error(bounded);
  auditPiValueFromEnvironment(env, "native-host-diagnostic", bounded, secretValues);
  return error;
}

export function meetsMinimum(version: string): boolean { const match = version.match(/(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?=\s|$)/); if (!match) return false; const actual = [Number(match[1]), Number(match[2]), Number(match[3])]; return actual[0] > 0 || actual[0] === 0 && (actual[1] > 84 || actual[1] === 84 && actual[2] >= 4); }
export function normalizePiEvent(raw: Record<string, unknown>, deployId: string, secrets: string[] = []): ActivityEvent {
  const safe = raw;
  const outerType = String(safe.type ?? safe.event ?? safe.kind ?? "text").toLowerCase();
  const assistant = record(safe.assistantMessageEvent);
  const nestedType = String(assistant?.type ?? "").toLowerCase();
  const type = outerType === "message_update" && /^toolcall_(?:start|delta|end)$/.test(nestedType) ? nestedType : outerType;
  const kind: ActivityEvent["kind"] = type === "tool_execution_end" || type === "tool_result" || type === "tool_execution_result" ? "tool_result" : type === "tool_execution_start" || type === "tool_use" || type === "tool_call" || type.startsWith("toolcall_") ? "tool_use" : type.includes("error") ? "error" : type.includes("think") ? "thinking" : type.includes("tool") ? "tool_use" : "text";
  const body = extractText(type.startsWith("toolcall_") && assistant ? assistant : safe) || type;
  const metadata = { ...allowMetadata(safe), ...toolCallMetadata(assistant) };
  const tool = typeof metadata.tool === "string" ? metadata.tool : metadata.toolName;
  if (typeof tool === "string") metadata.tool = tool;
  return createActivityEvent({ deployId, kind, source: "pi", body: body.length > MAX_BODY ? `${body.slice(0, MAX_BODY - 3)}...` : body, partType: type, metadata, timestamp: typeof safe.timestamp === "string" ? parseTimestamp(safe.timestamp).toISOString() : undefined });
}

interface ProjectedPiToolCall {
  callId: string;
  toolName: string;
  arguments?: unknown;
}

class PiActivityProjector {
  private readonly callsById = new Map<string, ProjectedPiToolCall>();
  private readonly callsByContentIndex = new Map<string, ProjectedPiToolCall>();
  private readonly projectedUses = new Set<string>();
  private readonly projectedResults = new Set<string>();
  private readonly diagnostics = new Set<string>();

  constructor(private readonly deployId: string, private readonly secrets: string[]) {}

  observeLine(line: string): ActivityEvent[] {
    try {
      const value = JSON.parse(line) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return [parsePiLine(line, this.deployId, this.secrets)];
      return this.observe(value as Record<string, unknown>);
    } catch {
      if (/^\s*[\[{]/.test(line)) return this.diagnostic("malformed-protocol: invalid Pi JSON record");
      return [parsePiLine(line, this.deployId, this.secrets)];
    }
  }

  observe(raw: Record<string, unknown>): ActivityEvent[] {
    const safe = raw;
    const assistant = record(safe.assistantMessageEvent);
    const nestedType = String(assistant?.type ?? "").toLowerCase();
    const contentIndex = String(assistant?.contentIndex ?? "");
    if (nestedType === "toolcall_start") {
      const partial = record(assistant?.partial);
      const content = Array.isArray(partial?.content) ? partial.content : [];
      const value = content.map((item) => record(item)).find((item) => item?.type === "toolCall");
      const call = this.toolCall(value?.id, value?.name, value?.arguments);
      if (call) { this.callsById.set(call.callId, call); this.callsByContentIndex.set(contentIndex, call); }
      return [];
    }
    if (nestedType === "toolcall_delta") return [];
    if (nestedType === "toolcall_end") {
      const finalCall = record(assistant?.toolCall);
      const prior = this.callsByContentIndex.get(contentIndex);
      const call = this.toolCall(finalCall?.id ?? prior?.callId, finalCall?.name ?? prior?.toolName, finalCall?.arguments ?? prior?.arguments);
      if (call) { this.callsById.set(call.callId, call); this.callsByContentIndex.set(contentIndex, call); }
      return [];
    }

    const type = String(safe.type ?? safe.event ?? safe.kind ?? "").toLowerCase();
    if (type === "tool_execution_update") return [];
    const isUse = type === "tool_execution_start" || type === "tool_running";
    const isResult = type === "tool_execution_end" || type === "tool_completed" || type === "tool_execution_result" || type === "tool_result";
    if (!isUse && !isResult) return [normalizePiEvent(safe, this.deployId, this.secrets)];

    const callIdValue = safe.toolCallId ?? safe.callId;
    const callId = typeof callIdValue === "string" ? callIdValue.trim() : "";
    if (!callId) return this.diagnostic(`malformed-tool: ${isUse ? "use" : "result"} is missing a call id`);
    const prior = this.callsById.get(callId);
    const toolNameValue = safe.toolName ?? safe.tool ?? prior?.toolName;
    const toolName = typeof toolNameValue === "string" ? toolNameValue.trim() : "";
    if (!toolName) return this.diagnostic(`malformed-tool: ${isUse ? "use" : "result"} ${callId} is missing a tool name`);
    const args = safe.args ?? prior?.arguments;
    const call: ProjectedPiToolCall = { callId, toolName, ...(args !== undefined ? { arguments: args } : {}) };
    this.callsById.set(callId, call);

    if (isUse) {
      if (this.projectedUses.has(callId)) return [];
      this.projectedUses.add(callId);
      return [normalizePiEvent({ ...safe, type: "tool_execution_start", toolCallId: callId, toolName, ...(args !== undefined ? { args } : {}) }, this.deployId, this.secrets)];
    }
    if (!this.projectedUses.has(callId)) return this.diagnostic(`malformed-tool: result ${callId} has no matching execution start`);
    if (this.projectedResults.has(callId)) return [];
    this.projectedResults.add(callId);
    return [normalizePiEvent({ ...safe, type: "tool_execution_end", toolCallId: callId, toolName, ...(args !== undefined ? { args } : {}) }, this.deployId, this.secrets)];
  }

  private toolCall(id: unknown, name: unknown, args: unknown): ProjectedPiToolCall | undefined {
    const callId = typeof id === "string" ? id.trim() : "";
    const toolName = typeof name === "string" ? name.trim() : "";
    return callId && toolName ? { callId, toolName, ...(args !== undefined ? { arguments: args } : {}) } : undefined;
  }

  private diagnostic(body: string): ActivityEvent[] {
    const safeBody = body.slice(0, MAX_BODY);
    if (this.diagnostics.has(safeBody)) return [];
    this.diagnostics.add(safeBody);
    return [createActivityEvent({ deployId: this.deployId, kind: "error", source: "pi", body: safeBody, partType: "protocol_diagnostic" })];
  }
}

export function projectPiActivity(events: Array<Record<string, unknown>>, deployId: string, secrets: string[] = []): ActivityEvent[] {
  const projector = new PiActivityProjector(deployId, secrets);
  return events.flatMap((event) => projector.observe(event));
}

interface TrackedPiToolCall extends PiToolProtocolOutcome {
  contentIndex: string;
  deltas: string[];
  ended: boolean;
  malformed: boolean;
  executionToolName?: string;
  executionArguments?: unknown;
  executionIdentityMismatch?: boolean;
}

class PiToolProtocolInspector {
  private readonly calls: TrackedPiToolCall[] = [];

  observe(raw: Record<string, unknown>): void {
    const assistant = record(raw.assistantMessageEvent);
    const nestedType = String(assistant?.type ?? "");
    const contentIndex = String(assistant?.contentIndex ?? "");
    if (nestedType === "toolcall_start") {
      const partial = record(assistant?.partial);
      const content = Array.isArray(partial?.content) ? partial.content : [];
      const call = content.map((item) => record(item)).find((item) => item?.type === "toolCall");
      if (call) this.calls.push({ contentIndex, callId: String(call.id ?? ""), toolName: String(call.name ?? "unknown"), deltas: [], ended: false, malformed: false, status: "incomplete", executionStarts: 0, executionEnds: 0 });
      return;
    }
    const active = [...this.calls].reverse().find((call) => call.contentIndex === contentIndex && !call.ended);
    if (nestedType === "toolcall_delta") {
      if (active) active.deltas.push(String(assistant?.delta ?? ""));
      return;
    }
    if (nestedType === "toolcall_end") {
      const finalCall = record(assistant?.toolCall);
      if (!active || !finalCall) return;
      active.callId = String(finalCall.id ?? active.callId);
      active.toolName = String(finalCall.name ?? active.toolName);
      active.arguments = finalCall.arguments;
      active.ended = true;
      try { active.malformed = active.deltas.length > 0 && !isDeepStrictEqual(JSON.parse(active.deltas.join("")), finalCall.arguments); }
      catch { active.malformed = true; }
      return;
    }
    const type = String(raw.type ?? "");
    if (type !== "tool_execution_start" && type !== "tool_execution_end") return;
    const callId = String(raw.toolCallId ?? "");
    const tracked = [...this.calls].reverse().find((call) => call.callId === callId);
    if (!tracked) return;
    if (typeof raw.toolName === "string") {
      if (tracked.executionToolName !== undefined && tracked.executionToolName !== raw.toolName) tracked.executionIdentityMismatch = true;
      tracked.executionToolName = raw.toolName;
    }
    if (raw.args !== undefined) tracked.executionArguments = raw.args;
    if (type === "tool_execution_start") tracked.executionStarts++;
    else tracked.executionEnds++;
  }

  outcomes(): PiToolProtocolOutcome[] {
    return this.calls.map((call) => {
      const executionMatches = !call.executionIdentityMismatch && (call.executionToolName === undefined || call.executionToolName === call.toolName);
      const argumentsMatch = call.executionArguments === undefined || call.arguments === undefined || isDeepStrictEqual(call.executionArguments, call.arguments);
      const executed = call.ended && call.executionStarts === 1 && call.executionEnds === 1 && executionMatches && argumentsMatch;
      const executionObserved = call.executionStarts > 0 || call.executionEnds > 0;
      const status = executed ? "executed" : executionObserved ? "execution-mismatch" : !call.ended ? "incomplete" : call.malformed ? "malformed" : "execution-mismatch";
      return { callId: call.callId, toolName: call.toolName, ...(call.arguments !== undefined ? { arguments: call.arguments } : {}), status, executionStarts: call.executionStarts, executionEnds: call.executionEnds };
    });
  }

  diagnostic(): string {
    const failed = this.outcomes().find((call) => call.status !== "executed");
    if (!failed) return "";
    const identity = `${failed.toolName} (${failed.callId || "missing call id"})`;
    if (failed.status === "incomplete") return `Incomplete Pi tool call ${identity}; execution was suppressed.`;
    if (failed.status === "malformed") return `Malformed Pi tool call ${identity}; execution was suppressed.`;
    return `Invalid Pi tool execution lifecycle for ${identity}: expected one start/end, observed ${failed.executionStarts}/${failed.executionEnds}.`;
  }
}

export function inspectPiToolProtocol(events: Array<Record<string, unknown>>): { outcomes: PiToolProtocolOutcome[]; diagnostic: string } {
  const inspector = new PiToolProtocolInspector();
  for (const event of events) inspector.observe(event);
  return { outcomes: inspector.outcomes(), diagnostic: inspector.diagnostic() };
}
function parsePiLine(line: string, deployId: string, secrets: string[] = []): ActivityEvent { try { const value = JSON.parse(line) as unknown; return Array.isArray(value) ? normalizePiEvent({ type: "message", content: value }, deployId, secrets) : normalizePiEvent(value as Record<string, unknown>, deployId, secrets); } catch { return createActivityEvent({ deployId, kind: "text", source: "pi", body: line.slice(0, MAX_BODY) }); } }
export function runPiManagedProcess(args: string[], cwd: string, env: NodeJS.ProcessEnv, opts: SpawnOpts, id: string, secrets: string[], supervision: PiSupervisionOptions = {}, startup?: PiStartupContext): Promise<PiCommandResult> {
  const spawnProcess = supervision.spawnProcess ?? spawn;
  const now = supervision.now ?? Date.now;
  const sleep = supervision.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const sendSignal = supervision.sendSignal ?? ((pid: number, signal: NodeJS.Signals) => process.kill(-pid, signal));
  const groupGone = supervision.processGroupGone ?? ((pid: number) => processGroupGone(pid));
  const injectedPersist = supervision.persistLine;
  const projector = new PiActivityProjector(opts.deployId, secrets);
  const audit = new PiRedactionAudit(opts.deployId, dirname(opts.primerPath));
  const persist = (line: string, path: string): void => injectedPersist ? injectedPersist(line, path, opts.deployId, secrets) : persistLine(line, path, opts.deployId, secrets, projector, audit);
  const writeLog = supervision.writeLog ?? writeFileSync;
  // Deployment lifetime is unbounded. Readiness, shutdown and cleanup retain
  // their own finite safety deadlines; legacy opts.timeoutMs is not a kill timer.
  let selected: ReturnType<typeof resolveSelectedPiLaunch>;
  let child: ChildProcess;
  try {
    selected = resolveSelectedPiLaunch();
    env = browserLifecycleEnvironment({ ...env, PA_DEPLOYMENT_ID: opts.deployId, PA_DEPLOYMENT_DIR: dirname(opts.primerPath) });
    env = piPromptEnvironment(env, Boolean(selected));
    child = spawnProcess(selected?.entryFile ?? "pi", selected ? ["--pa-managed-child", ...args] : args,
      { cwd, env: selected ? selectedPiEnvironment(selected, env) : env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch { return Promise.resolve(piPromptStartFailure(args, dirname(opts.primerPath), false)); }
  let runtimePid = child.pid;
  let completion!: Promise<PiCommandResult>;
  completion = new Promise((resolveResult) => {
    let stdout = ""; let stderr = ""; let carry = ""; let terminalError = ""; let settled = false; let directClosed = false; let normalExit = false; let rawExitCode: number | undefined; let cleanupPending = false; let cleanupVerified = false; let cleanupDeadline = 0; let cleanupStatus = 1; let cleanupError: Error | undefined; let onShutdown: (() => void) | undefined;
    const protocol = new PiToolProtocolInspector();
    const presentation = new PiStartupPresentation(id, startup);
    const rawDecoder = new StringDecoder("utf8"), visibleDecoder = new StringDecoder("utf8");
    let rawStderr = "";
    const presentStderr = (bytes: Buffer): void => { stderr = tail(stderr + visibleDecoder.write(bytes), MAX_STDERR); };
    const outputPath = resolve(dirname(opts.primerPath), "pi-output.jsonl");
    const settle = (status: number | null, error?: Error): void => {
      if (settled) return;
      if (onShutdown) supervision.shutdownSignal?.removeEventListener("abort", onShutdown);
      presentStderr(presentation.close());
      stderr = tail(stderr + visibleDecoder.end(), MAX_STDERR);
      settled = true;
      resolveResult({ status, stdout, stderr, ...(error ? { spawnError: error } : {}), metadata: { pid: runtimePid, sessionId: id, normalExit, ...(rawExitCode !== undefined ? { rawExitCode } : {}), ...(terminalError ? { terminalError } : {}), ...(cleanupPending ? { cleanupVerified } : {}) } });
    };
    const requestCleanup = (status: number, error: Error): void => {
      if (settled || cleanupPending) return;
      cleanupPending = true; cleanupStatus = status; cleanupError = error; cleanupDeadline = now() + PROCESS_TREE_TIMEOUT;
      try { if (child.pid) sendSignal(child.pid, "SIGTERM"); } catch { /* already exited */ }
      void (async () => {
        let killSent = false;
        while (now() < cleanupDeadline) {
          const groupGoneNow = !child.pid || groupGone(child.pid);
          if (directClosed && groupGoneNow) { cleanupVerified = true; break; }
          if (!killSent && now() >= cleanupDeadline - PROCESS_TREE_TIMEOUT + TERM_GRACE) {
            killSent = true;
            try { if (child.pid) sendSignal(child.pid, "SIGKILL"); } catch { /* already exited */ }
          }
          await sleep(Math.min(PROCESS_TREE_POLL, Math.max(1, cleanupDeadline - now())));
        }
        if (!cleanupVerified) cleanupVerified = directClosed && (!child.pid || groupGone(child.pid));
        if (!cleanupVerified) cleanupError = new Error(`${cleanupError?.message ?? "Pi cleanup failed"}; process tree cleanup deadline exceeded`);
        settle(cleanupStatus, cleanupError);
      })();
    };
    const finish = (status: number, error?: Error): void => {
      if (settled || cleanupPending) return;
      try {
        if (carry) { observeProtocolLine(protocol, carry); terminalError ||= terminalErrorFromLine(carry, secrets); persist(carry, outputPath); carry = ""; }
        if (opts.logFile) {
          const log = stdout + rawStderr + rawDecoder.end();
          writeLog(opts.logFile, log, "utf8");
          audit.observe("pi-log", log, secrets);
        }
        terminalError ||= protocol.diagnostic();
        settle(status, error);
      } catch (error) { requestCleanup(1, error instanceof Error ? error : new Error(String(error))); }
    };
    const consume = (chunk: Buffer, stream: "stdout" | "stderr"): void => {
      if (stream === "stderr") {
        rawStderr = tail(rawStderr + rawDecoder.write(chunk), MAX_STDERR);
        presentStderr(presentation.push(chunk));
        return;
      }
      // JSON stdout is never filtered. Its first event ends stderr startup,
      // even when it interleaves with a partial warning on the other pipe.
      presentStderr(presentation.close());
      const text = chunk.toString("utf8");
      stdout = tail(stdout + text, MAX_CAPTURE); carry = tail(carry + text, MAX_CARRY);
      const lines = carry.split("\n"); carry = tail(lines.pop() ?? "", MAX_CARRY);
      for (const line of lines) {
        observeProtocolLine(protocol, line); terminalError ||= terminalErrorFromLine(line, secrets);
        try { persist(line, outputPath); }
        catch (error) { requestCleanup(1, error instanceof Error ? error : new Error(String(error))); return; }
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => { if (!cleanupPending) consume(chunk, "stdout"); }); child.stderr?.on("data", (chunk: Buffer) => { if (!cleanupPending) consume(chunk, "stderr"); });
    child.once("error", (error) => { if (!cleanupPending) settle(null, error); }); child.once("close", (code, signal) => { directClosed = true; normalExit = !cleanupPending && code !== null && signal == null; rawExitCode = code ?? undefined; if (!cleanupPending) finish(code ?? 1, code === 0 ? undefined : new Error(`Pi exited with code ${code ?? 1}`)); });
    if (supervision.shutdownSignal) {
      onShutdown = () => {
        const reason = typeof supervision.shutdownSignal?.reason === "string" ? supervision.shutdownSignal.reason : "signal";
        requestCleanup(reason === "SIGINT" ? 130 : 143, new Error(`runner-shutdown: Pi supervisor received ${reason}`));
      };
      supervision.shutdownSignal.addEventListener("abort", onShutdown, { once: true });
      if (supervision.shutdownSignal.aborted) onShutdown();
    }
    const admit = (pid: number): void => {
      if (settled || cleanupPending) throw new Error("Pi startup was cancelled before native child admission");
      runtimePid = pid;
      recordPiReadonlyRoleProcessIdentity(env, opts.deployId, dirname(opts.primerPath), pid);
      supervision.onSpawn?.(pid);
    };
    try {
      if (!child.pid) throw new Error("Pi child did not expose a process id");
      if (selected) {
        void awaitSelectedPiChild(selected, child.pid).then(gate => { admit(gate.pid); gate.release(); })
          .catch(error => requestCleanup(1, error instanceof Error ? error : new Error(String(error))));
      } else admit(child.pid);
    } catch (error) {
      requestCleanup(1, error instanceof Error ? error : new Error(String(error)));
    }
  });
  return finishPiPromptLifecycle(finishBrowserLifecycle(completion, env), args, dirname(opts.primerPath));
}

function piPromptEnvironment(env: NodeJS.ProcessEnv, selected: boolean): NodeJS.ProcessEnv {
  if (selected) return env; // The immutable selected host owns its in-process expansion.
  const preload = new URL("../dist/prompt-preload.js", import.meta.url);
  if (!existsSync(fileURLToPath(preload))) throw new Error(piPromptDiagnostic());
  return { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ` : ""}--import=${preload.href}` };
}

function piPromptStartFailure(args: readonly string[], root: string, uncertain: boolean): PiCommandResult {
  if (!uncertain) {
    try { cleanupPiPromptArgs(args, root); }
    catch { uncertain = true; }
  }
  return { status: 1, stdout: "", stderr: uncertain ? piPromptCleanupDiagnostic() :
    "Pi runtime did not start.\nCondition: Runtime launch failed before a child was established.\nSource: Launcher setup and OS process creation (PI_PROCESS_START).\nReason: The selected executable, preload or native start gate could not be prepared or spawned; the unconsumed prompt was removed.\nCorrection: Ask the runtime owner to inspect this original launch. Impact: none. Actor: agent or operator. New approval: not required to ask; repairs need their owner. Prerequisite: preserve original launch evidence.\nResume Action: Correct the original launch prerequisite before requesting another start; admission runs again.",
    metadata: { cleanupVerified: !uncertain } };
}

async function finishPiPromptLifecycle(completion: Promise<PiCommandResult>, args: readonly string[], root: string): Promise<PiCommandResult> {
  let result: PiCommandResult;
  try { result = await completion; }
  catch { return piPromptStartFailure(args, root, true); }
  // Unknown process termination retains the input; it must not become a successful cleanup.
  if (result.metadata?.["cleanupVerified"] === false) return result;
  try { cleanupPiPromptArgs(args, root); }
  catch { return { ...result, status: 1, stderr: piPromptCleanupDiagnostic(), metadata: { ...result.metadata, cleanupVerified: false } }; }
  return result;
}

/** Both the foreground PTY and persistent background runner await owned browser
 * teardown on normal exit, cancellation, timeout and failure. A separate daemon
 * watches this supervisor's start identity in case it is killed abruptly. */
export async function finishBrowserLifecycle(result: Promise<PiCommandResult>, env: NodeJS.ProcessEnv, cleanup: (env: NodeJS.ProcessEnv) => Promise<void> = cleanupManagedBrowser): Promise<PiCommandResult> {
  try { return await result; }
  finally { await cleanup(env); }
}

interface BackgroundLaunchInput {
  cwd: string;
  env: NodeJS.ProcessEnv;
  opts: SpawnOpts;
  id: string;
  model?: string;
  provider?: string;
  secrets: string[];
  supervision: PiSupervisionOptions;
  protectedValidationLaunch?: PiProtectedValidationLaunch;
  startup: PiStartupContext;
}

async function launchPiBackgroundRunner(input: BackgroundLaunchInput): Promise<PiCommandResult> {
  const deployDir = dirname(input.opts.primerPath);
  const configPath = resolve(deployDir, PI_BACKGROUND_CONFIG_FILE);
  const ownershipPath = resolve(deployDir, PI_SUPERVISOR_FILE);
  const handoffPath = resolve(deployDir, PI_REPOSITORY_HANDOFF_FILE);
  const validationHandoffPath = resolve(deployDir, PI_VALIDATION_HANDOFF_FILE);
  const ownershipToken = randomUUID();
  const plan = input.opts.executionPlan;
  if ((input.opts.repositoryLease || input.opts.repositoryBorrower) && !plan) {
    return { status: null, stdout: "", stderr: "", spawnError: new Error("runner-launcher: repository authority requires an authoritative execution plan"), metadata: { sessionId: input.id } };
  }
  const repositoryHandoff: PiRepositoryHandoff | undefined = input.opts.repositoryLease && plan
    ? { schemaVersion: 1, deploymentId: input.opts.deployId, repositoryLease: { ...input.opts.repositoryLease, repositoryGitDir: plan.repositoryGitDir, repositoryGitCommonDir: plan.repositoryGitCommonDir } }
    : input.opts.repositoryBorrower && plan
      ? { schemaVersion: 1, deploymentId: input.opts.deployId, repositoryBorrower: { ...input.opts.repositoryBorrower, repositoryGitDir: plan.repositoryGitDir, repositoryGitCommonDir: plan.repositoryGitCommonDir } }
      : undefined;
  const config: PiBackgroundConfig = {
    schemaVersion: 1,
    ownershipToken,
    deploymentId: input.opts.deployId,
    team: input.env["PA_TEAM"] || plan?.team || "unknown",
    mode: plan?.mode ?? input.env["PA_MODE"],
    environment: { PA_TEAM: plan?.environment?.["PA_TEAM"] ?? input.env["PA_TEAM"], PA_MODE: plan?.environment?.["PA_MODE"] ?? input.env["PA_MODE"] },
    ...(plan?.modeCapabilityBinding ? { modeCapabilityBinding: plan.modeCapabilityBinding } : {}),
    cwd: input.cwd,
    ...(plan ? { repoKey: plan.repoKey, repoRoot: plan.repoRoot, worktreeRoot: plan.worktreeRoot, ...(plan.ticket ? { ticketId: plan.ticket } : {}), ...(plan.repositoryAdmission.slot ? { repositorySlot: plan.repositoryAdmission.slot } : {}) } : {}),
    primerPath: input.opts.primerPath,
    logFile: input.opts.logFile ?? resolve(deployDir, "pi.log"),
    sessionId: input.id,
    startup: input.startup,
    ...(input.model ? { model: input.model } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    managed: plan !== undefined,
    skills: hasModeResources(plan?.modeCapabilityBinding) ? [] : plan?.skills.map((skill) => skill.path) ?? [],
    ...(plan?.trustedExtension ? { trustedExtension: plan.trustedExtension } : {}),
    ...(repositoryHandoff ? { repositoryHandoffPath: handoffPath } : {}),
    ...(input.protectedValidationLaunch ? { validationHandoffPath } : {}),
    ...(plan?.treehouse ? { registryEvidence: {
      ...(plan.treehouse.parentDeploymentId ? { parent_deployment_id: plan.treehouse.parentDeploymentId } : {}),
      builder_authority: plan.treehouse.authority,
      treehouse_path: plan.treehouse.path,
      treehouse_lease_id: plan.treehouse.leaseId,
      treehouse_lease_holder: plan.treehouse.leaseHolder,
      branch_state: plan.treehouse.branchState,
      branch_base_sha: plan.treehouse.baseSha,
      branch_head_sha: plan.treehouse.headSha,
      ticket_slot_id: plan.treehouse.ticketSlotId,
      repository_permit: plan.treehouse.repositoryPermit,
    } } : {}),
  };
  try {
    if (repositoryHandoff) writePiRepositoryHandoff(handoffPath, repositoryHandoff);
    if (input.protectedValidationLaunch) {
      if (input.protectedValidationLaunch.deploymentId !== input.opts.deployId) throw new Error("Pi validation handoff deployment identity mismatch");
      writePiProtectedValidationLaunch(validationHandoffPath, input.protectedValidationLaunch);
    }
    writePiBackgroundConfig(configPath, config);
  } catch (error) {
    safeUnlink(handoffPath);
    safeUnlink(validationHandoffPath);
    return { status: null, stdout: "", stderr: "", spawnError: new Error(`runner-launcher: ${boundedRunnerDiagnostic(error, input.secrets)}`), metadata: { sessionId: input.id } };
  }

  const runnerPath = resolve(dirname(fileURLToPath(import.meta.url)), "background-runner.js");
  const launch = input.supervision.launchBackgroundRunner ?? ((path, backgroundConfig, options) =>
    spawn(process.execPath, [path, backgroundConfig], { ...options, detached: true, stdio: "ignore" })
  );
  let runner: ChildProcess;
  try {
    runner = launch(runnerPath, configPath, { cwd: input.cwd, env: input.env });
  } catch (error) {
    safeUnlink(configPath);
    safeUnlink(handoffPath);
    safeUnlink(validationHandoffPath);
    return { status: null, stdout: "", stderr: "", spawnError: new Error(`runner-launcher: ${boundedRunnerDiagnostic(error, input.secrets)}`), metadata: { sessionId: input.id } };
  }

  let launchError: Error | undefined;
  const onError = (error: Error): void => { launchError = error; };
  runner.once("error", onError);
  const readOwnership = input.supervision.readBackgroundOwnership ?? readPiSupervisorOwnership;
  const now = input.supervision.readinessNow ?? (() => performance.now());
  const wait = input.supervision.readinessSleep ?? ((milliseconds: number) => new Promise<void>((resolveValue) => setTimeout(resolveValue, milliseconds)));
  const timeoutMs = Math.min(BACKGROUND_READINESS_TIMEOUT_MS, Math.max(1, input.supervision.readinessTimeoutMs ?? BACKGROUND_READINESS_TIMEOUT_MS));
  const readinessStartedAt = now();
  const deadline = readinessStartedAt + timeoutMs;
  let ownership: PiSupervisorOwnership | undefined;
  while (now() < deadline) {
    if (launchError) break;
    try { ownership = readOwnership(ownershipPath); } catch (error) {
      launchError = error instanceof Error ? error : new Error(String(error));
      break;
    }
    if (ownership?.deploymentId === input.opts.deployId && ownership.ownershipToken === ownershipToken) {
      if (ownership.ready && (ownership.state === "active" || ownership.state === "finalizing" || ownership.state === "finalized") && (!repositoryHandoff || !existsSync(handoffPath)) && (!input.protectedValidationLaunch || !existsSync(validationHandoffPath))) break;
      if (ownership.state === "failed") {
        launchError = new Error(ownership.error ?? "Pi background supervisor failed before readiness");
        break;
      }
    }
    await wait(Math.min(BACKGROUND_READINESS_POLL_MS, Math.max(1, deadline - now())));
  }
  runner.removeListener("error", onError);

  const ready = ownership?.deploymentId === input.opts.deployId
    && ownership.ownershipToken === ownershipToken
    && ownership.ready
    && (!repositoryHandoff || !existsSync(handoffPath))
    && (!input.protectedValidationLaunch || !existsSync(validationHandoffPath))
    && (ownership.state === "active" || ownership.state === "finalizing" || ownership.state === "finalized");
  if (!ready) {
    const cleanup = await terminateRunner(runner.pid, input.supervision, now, wait, readinessStartedAt + PROCESS_TREE_TIMEOUT);
    let configCleanupError: string | undefined;
    const retainAdmissionEvidence = ownership?.deploymentId === input.opts.deployId && ownership.ownershipToken === ownershipToken && ownership.admissionRejected === "repository-isolation";
    try { if (!retainAdmissionEvidence) { safeUnlinkOwnedBackgroundConfig(configPath, ownershipToken); safeUnlink(handoffPath); safeUnlink(validationHandoffPath); } }
    catch (error) { configCleanupError = `config cleanup failed: ${boundedRunnerDiagnostic(error, input.secrets)}`; }
    // Reobserve this exact supervisor after termination: it may have published
    // retained-input uncertainty during shutdown. Prose is never lifecycle authority.
    let inputCleanupVerified = false;
    try {
      const terminal = readOwnership(ownershipPath);
      const matching = terminal?.deploymentId === input.opts.deployId && terminal.ownershipToken === ownershipToken;
      inputCleanupVerified = Boolean(matching && (terminal.state === "failed" || terminal.state === "finalized") && terminal.cleanupVerified !== false);
      if (ownership?.deploymentId === input.opts.deployId && ownership.ownershipToken === ownershipToken && ownership.cleanupVerified === false) inputCleanupVerified = false;
    } catch { inputCleanupVerified = false; }
    const baseReason = launchError ? boundedRunnerDiagnostic(launchError, input.secrets) : `ownership was not established within ${timeoutMs}ms`;
    const reason = [baseReason, cleanup.diagnostic, configCleanupError].filter(Boolean).join("; ");
    return { status: null, stdout: "", stderr: "", spawnError: new Error(`runner-readiness: ${reason}`), metadata: { sessionId: input.id, cleanupVerified: cleanup.verified && inputCleanupVerified && !configCleanupError && !retainAdmissionEvidence, ...(runner.pid ? { supervisorPid: runner.pid } : {}) } };
  }
  const established = ownership!;
  runner.unref();
  return {
    status: 0,
    stdout: "",
    stderr: "",
    metadata: {
      sessionId: input.id,
      pending: true,
      supervisorPid: established.supervisorPid,
      ...(established.childPid ? { pid: established.childPid } : {}),
      ownershipFile: ownershipPath,
      ...(established.cleanupVerified === false ? { cleanupVerified: false } : {}),
      ...(input.opts.repositoryLease ? { repositoryLeaseTransferred: true } : {}),
      ...(input.opts.repositoryBorrower ? { repositoryBorrowerTransferred: true } : {}),
    },
  };
}

export function redactPiProtectedReviewPrimer(primer: string, authorizationId: string, requiredSection?: string): string {
  // A v1 objective may spell any ASCII token character with a JSON Unicode
  // escape. Redact equivalent spellings too, without changing stored authority.
  const spelling = [...authorizationId].map((character) => {
    const literal = character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return `(?:${literal}|\\\\u${character.charCodeAt(0).toString(16).padStart(4, "0")})`;
  }).join("");
  const pattern = new RegExp(spelling, "gi");
  if (!pattern.test(primer)) throw new Error("protected reviewer primer does not contain the admitted authorization to redact");
  pattern.lastIndex = 0;
  const redacted = primer.replace(pattern, "[protected-review-authorization]");
  if (requiredSection && !redacted.includes(requiredSection))
    throw new Error("Protected review redaction conflicts with required team instructions");
  if (pattern.test(redacted)) throw new Error("protected reviewer primer authorization redaction could not be proven exact");
  return redacted;
}

export function buildPiBackgroundArgs(config: PiBackgroundConfig, reviewerContext?: PiReviewerValidationContext): string[] {
  const args = ["--print", "--mode", "json", "--session-id", config.sessionId];
  if (config.model) args.push("--model", config.model);
  if (config.provider) args.push("--provider", config.provider);
  if (config.managed || config.validationHandoffPath || reviewerContext) args.push("--no-skills");
  if (config.validationHandoffPath || reviewerContext) args.push("--no-extensions");
  if (config.managed) {
    for (const skill of config.skills) args.push("--skill", skill);
    if (config.trustedExtension) args.push("--extension", config.trustedExtension);
  }
  const primer = readPiPrimer(config.primerPath);
  if (!reviewerContext) {
    args.push(preparePiPrompt(config.primerPath));
    return args;
  }

  const authorizationId = reviewerContext.authorizationId;
  if (primer.includes(authorizationId)) {
    throw new Error("protected reviewer ordinary primer still contains the one-use authorization");
  }
  const metadata = piReviewerValidationPrompt(reviewerContext);
  const open = "<protected-review-metadata>";
  const close = "</protected-review-metadata>";
  const openIndex = metadata.indexOf(open);
  const closeIndex = metadata.indexOf(close);
  const authorizationIndex = metadata.indexOf(authorizationId);
  if (openIndex !== 0 || closeIndex <= openIndex || closeIndex + close.length !== metadata.length
    || occurrences(metadata, authorizationId) !== 1
    || authorizationIndex <= openIndex + open.length || authorizationIndex >= closeIndex) {
    throw new Error("protected reviewer authorization placement could not be proven exact");
  }
  const reviewerInput = `${primer}\n\n${metadata}`;
  if (occurrences(reviewerInput, authorizationId) !== 1) {
    throw new Error("protected reviewer input must contain the one-use authorization exactly once");
  }
  args.push(preparePiPrompt(config.primerPath, reviewerInput));
  return args;
}

function occurrences(input: string, value: string): number {
  return value.length === 0 ? 0 : input.split(value).length - 1;
}

export function writePiBackgroundConfig(path: string, config: PiBackgroundConfig): void {
  mkdirSync(dirname(path), { recursive: true });
  const body = `${JSON.stringify(config)}\n`;
  if (Buffer.byteLength(body) > MAX_BACKGROUND_CONFIG_BYTES) throw new Error(`Pi background configuration exceeds ${MAX_BACKGROUND_CONFIG_BYTES} bytes`);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, body, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

export function readPiBackgroundConfig(path: string): PiBackgroundConfig {
  const body = readFileSync(path, "utf8");
  if (Buffer.byteLength(body) > MAX_BACKGROUND_CONFIG_BYTES) throw new Error(`runner-readiness: Pi background configuration exceeds ${MAX_BACKGROUND_CONFIG_BYTES} bytes`);
  const value = JSON.parse(body) as Partial<PiBackgroundConfig>;
  const repositoryHandoffPath = value.repositoryHandoffPath;
  const validRepositoryHandoffPath = repositoryHandoffPath === undefined || (typeof repositoryHandoffPath === "string" && resolve(repositoryHandoffPath) === repositoryHandoffPath);
  const validationHandoffPath = value.validationHandoffPath;
  const validValidationHandoffPath = validationHandoffPath === undefined || (typeof validationHandoffPath === "string" && resolve(validationHandoffPath) === validationHandoffPath);
  const validRepositoryEvidence = (value.repoKey === undefined || typeof value.repoKey === "string")
    && (value.ticketId === undefined || typeof value.ticketId === "string")
    && (value.repoRoot === undefined || (typeof value.repoRoot === "string" && resolve(value.repoRoot) === value.repoRoot))
    && (value.worktreeRoot === undefined || (typeof value.worktreeRoot === "string" && resolve(value.worktreeRoot) === value.worktreeRoot))
    && (value.repositorySlot === undefined || value.repositorySlot === "orchestrator" || value.repositorySlot === "implement")
    && (value.managed !== true || (typeof value.repoRoot === "string" && typeof value.worktreeRoot === "string" && value.cwd === value.worktreeRoot));
  const registry = value.registryEvidence as Partial<PiRegistryCorrelation> | undefined;
  const validRegistryEvidence = registry === undefined || (
    (registry.builder_authority === "orchestrator" || registry.builder_authority === "parented-implement" || registry.builder_authority === "standalone-implement")
    && (registry.parent_deployment_id === undefined || typeof registry.parent_deployment_id === "string")
    && typeof registry.treehouse_path === "string" && resolve(registry.treehouse_path) === registry.treehouse_path
    && registry.treehouse_path === value.worktreeRoot && value.cwd === value.worktreeRoot
    && typeof registry.treehouse_lease_id === "string" && typeof registry.treehouse_lease_holder === "string"
    && registry.branch_state === "materialized"
    && (registry.branch_base_sha === undefined || (typeof registry.branch_base_sha === "string" && /^[0-9a-f]{40}$/.test(registry.branch_base_sha)))
    && typeof registry.branch_head_sha === "string" && /^[0-9a-f]{40}$/.test(registry.branch_head_sha)
    && typeof registry.ticket_slot_id === "string" && (registry.repository_permit === 1 || registry.repository_permit === 2 || registry.repository_permit === 3 || registry.repository_permit === 4)
  );
  if (value.schemaVersion !== 1 || typeof value.ownershipToken !== "string" || typeof value.deploymentId !== "string" || typeof value.team !== "string" || typeof value.cwd !== "string" || typeof value.primerPath !== "string" || typeof value.logFile !== "string" || typeof value.sessionId !== "string" || typeof value.managed !== "boolean" || !Array.isArray(value.skills) || !value.skills.every((skill) => typeof skill === "string") || !validRepositoryHandoffPath || !validValidationHandoffPath || !validRepositoryEvidence || !validRegistryEvidence || !validPiStartupContext(value.startup) || value.repositoryLease !== undefined || value.repositoryBorrower !== undefined) {
    throw new Error("runner-readiness: Pi background configuration is malformed");
  }
  return value as PiBackgroundConfig;
}

export function writePiRepositoryHandoff(path: string, handoff: PiRepositoryHandoff): void {
  const body = `${JSON.stringify(handoff)}\n`;
  if (Buffer.byteLength(body) > MAX_BACKGROUND_CONFIG_BYTES || !validPiRepositoryHandoff(handoff)) throw new Error(`Pi repository handoff is malformed or exceeds ${MAX_BACKGROUND_CONFIG_BYTES} bytes`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error("Pi repository handoff parent must be a real directory");
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    linkSync(temporary, path);
  } finally {
    safeUnlink(temporary);
  }
}

export function readPiRepositoryHandoff(path: string): PiRepositoryHandoff {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_BACKGROUND_CONFIG_BYTES) throw new Error("runner-readiness: Pi repository handoff is insecure or oversized");
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!validPiRepositoryHandoff(value)) throw new Error("runner-readiness: Pi repository handoff is malformed");
  return value;
}

function validPiRepositoryHandoff(value: unknown): value is PiRepositoryHandoff {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const lease = row["repositoryLease"] as Record<string, unknown> | undefined;
  const borrower = row["repositoryBorrower"] as Record<string, unknown> | undefined;
  const ticketSlot = lease?.["ticketSlot"] as Record<string, unknown> | undefined;
  const validTicketSlot = ticketSlot === undefined || (typeof ticketSlot === "object"
    && typeof ticketSlot["canonicalRepoKey"] === "string"
    && typeof ticketSlot["canonicalRepoRoot"] === "string"
    && ticketSlot["canonicalRepoRoot"] === lease?.["canonicalRepoRoot"]
    && typeof ticketSlot["ticket"] === "string"
    && typeof ticketSlot["slotToken"] === "string"
    && typeof ticketSlot["slotId"] === "string"
    && (ticketSlot["repositoryPermit"] === 1 || ticketSlot["repositoryPermit"] === 2 || ticketSlot["repositoryPermit"] === 3 || ticketSlot["repositoryPermit"] === 4));
  const validLease = lease !== undefined && typeof lease === "object" && typeof lease["canonicalRepoRoot"] === "string" && typeof lease["ownershipToken"] === "string"
    && (lease["worktreeRoot"] === undefined || typeof lease["worktreeRoot"] === "string")
    && validPhysicalAbsoluteDirectory(lease["repositoryGitDir"])
    && validPhysicalAbsoluteDirectory(lease["repositoryGitCommonDir"])
    && (lease["slot"] === undefined || lease["slot"] === "orchestrator" || lease["slot"] === "implement")
    && validTicketSlot;
  const approvedPaths = borrower?.["approvedMutationPaths"];
  const validApprovedPaths = approvedPaths === undefined || (Array.isArray(approvedPaths) && approvedPaths.length <= 512 && approvedPaths.every((path) => typeof path === "string" && path.length > 0 && path.length <= 1_024));
  const validBorrower = borrower !== undefined && typeof borrower === "object" && typeof borrower["canonicalRepoRoot"] === "string" && (borrower["worktreeRoot"] === undefined || typeof borrower["worktreeRoot"] === "string")
    && validPhysicalAbsoluteDirectory(borrower["repositoryGitDir"])
    && validPhysicalAbsoluteDirectory(borrower["repositoryGitCommonDir"])
    && typeof borrower["borrowerToken"] === "string" && typeof borrower["parentDeploymentId"] === "string" && typeof borrower["deploymentId"] === "string" && validApprovedPaths;
  return row["schemaVersion"] === 1 && typeof row["deploymentId"] === "string" && (validLease !== validBorrower);
}

function validPhysicalAbsoluteDirectory(value: unknown): value is string {
  if (typeof value !== "string" || !isAbsolute(value) || resolve(value) !== value) return false;
  try {
    const stat = lstatSync(value);
    return stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(value) === value;
  } catch {
    return false;
  }
}

export function readPiSupervisorOwnership(path: string): PiSupervisorOwnership | undefined {
  if (!existsSync(path)) return undefined;
  const body = readFileSync(path, "utf8");
  if (Buffer.byteLength(body) > 16 * 1024) throw new Error("Pi supervisor ownership evidence exceeds 16384 bytes");
  const value = JSON.parse(body) as Partial<PiSupervisorOwnership>;
  if (value.schemaVersion !== 1 || typeof value.deploymentId !== "string" || typeof value.ownershipToken !== "string" || typeof value.state !== "string" || typeof value.ready !== "boolean" || !Number.isInteger(value.supervisorPid) || Number(value.supervisorPid) <= 0 || typeof value.updatedAt !== "string" || !Number.isInteger(value.finalizationDeadlineMs) || (value.cleanupVerified !== undefined && value.cleanupVerified !== false) || (value.admissionRejected !== undefined && value.admissionRejected !== "repository-isolation")) throw new Error("Pi supervisor ownership evidence is malformed");
  return value as PiSupervisorOwnership;
}

export function writePiSupervisorOwnership(path: string, ownership: PiSupervisorOwnership): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(ownership)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

async function terminateRunner(pid: number | undefined, supervision: PiSupervisionOptions, now: () => number, wait: (milliseconds: number) => Promise<void>, deadline: number): Promise<{ verified: boolean; diagnostic?: string }> {
  if (!pid) return { verified: false, diagnostic: "runner cleanup remained unverifiable because the launcher exposed no process id" };
  const sendSignal = supervision.sendSignal ?? ((target: number, signal: NodeJS.Signals) => {
    try { process.kill(-target, signal); } catch { process.kill(target, signal); }
  });
  const groupGone = supervision.processGroupGone ?? processGroupGone;
  const startedAt = now();
  let killSent = false;
  try { sendSignal(pid, "SIGTERM"); } catch { /* process may already be gone */ }
  while (now() < deadline) {
    if (groupGone(pid)) return { verified: true };
    if (!killSent && now() - startedAt >= TERM_GRACE) {
      killSent = true;
      try { sendSignal(pid, "SIGKILL"); } catch { /* process may already be gone */ }
    }
    await wait(Math.min(PROCESS_TREE_POLL, Math.max(1, deadline - now())));
  }
  return groupGone(pid)
    ? { verified: true }
    : { verified: false, diagnostic: `runner cleanup failed: process group ${pid} remained before the ${PROCESS_TREE_TIMEOUT}ms launch deadline` };
}
function safeUnlinkOwnedBackgroundConfig(path: string, ownershipToken: string): void {
  if (!existsSync(path)) return;
  const body = readFileSync(path, "utf8");
  if (Buffer.byteLength(body) > MAX_BACKGROUND_CONFIG_BYTES) return;
  let value: unknown;
  try { value = JSON.parse(body); } catch { return; }
  if (!value || typeof value !== "object" || Array.isArray(value) || (value as Record<string, unknown>)["ownershipToken"] !== ownershipToken) return;
  safeUnlink(path);
}
function safeUnlink(path: string): void { try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
function withoutParentLeaseCapability(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const safe = { ...env };
  delete safe[PI_PARENT_LEASE_CAPABILITY_ENV];
  return safe;
}
function boundedRunnerDiagnostic(error: unknown, _secrets: string[]): string { return tail(error instanceof Error ? error.message : String(error), MAX_STDERR); }

function readableIsFlowing(input: NodeJS.ReadStream): boolean { return input.readableFlowing === true; }

async function runPiForeground(args: string[], cwd: string, env: NodeJS.ProcessEnv, opts: SpawnOpts, id: string, secrets: string[], supervision: PiSupervisionOptions, startup?: PiStartupContext, launchBoundary?: Pick<PiLaunchLifecycle, "attempting"> & Partial<Pick<PiLaunchLifecycle, "bindSelectedGate">>, phaseDispatch?: BuilderPhaseDispatchGate, manager = false): Promise<PiCommandResult> {
  const deployDir = dirname(opts.primerPath);
  let terminalAtLaunch: ReturnType<typeof readPiTerminalStatus>;
  let selected: ReturnType<typeof resolveSelectedPiLaunch>;
  let gate: ReturnType<typeof createRuntimeStartGate> | null;
  let pty: IPty;
  let herdrExitCleanup: HerdrExitCleanup | undefined;
  let herdrCleanup: HerdrExitCleanupResult | undefined, herdrDeathEvidence: HerdrChildDeathEvidence | undefined;
  let spawnAttempted = false;
  let journalGate = false;
  let dispatchAttempted = false;
  let gateClosure: ReturnType<PiLaunchLifecycle["bindSelectedGate"]> | undefined;
  try {
    env = browserLifecycleEnvironment({ ...env, PA_DEPLOYMENT_ID: opts.deployId, PA_DEPLOYMENT_DIR: deployDir });
    terminalAtLaunch = readPiTerminalStatus(deployDir);
    selected = resolveSelectedPiLaunch();
    env = piPromptEnvironment(env, Boolean(selected));
    gate = opts.beforeRuntimeStart && !selected ? createRuntimeStartGate(dirname(opts.primerPath), args, env) : null;
    const childEnv = selected ? selectedPiEnvironment(selected, env) : gate?.env ?? env;
    const herdr = await prepareForegroundHerdrRelay(env, childEnv, Boolean(selected));
    herdrExitCleanup = herdr.relay;
    // Neither an injected PTY nor the fallback gate can produce selected
    // closure. They still cross the original durable attempt fence.
    journalGate = Boolean(selected && (launchBoundary?.bindSelectedGate || phaseDispatch || manager) && !supervision.spawnPty);
    if ((phaseDispatch || manager) && !journalGate) throw selectedPiLaunchError("startup");
    phaseDispatch?.publishWorkerDescriptor();
    phaseDispatch?.beforeSpawn();
    launchBoundary?.attempting();
    spawnAttempted = true;
    pty = (supervision.spawnPty ?? spawnPty)(selected?.entryFile ?? gate?.file ?? "pi", selected ? [journalGate ? SELECTED_JOURNAL_ARGUMENT : "--pa-managed-child", ...args] : gate?.args ?? args,
      { name: "xterm-256color", cols: supervision.columns ?? process.stdout.columns ?? 80, rows: supervision.rows ?? process.stdout.rows ?? 24, cwd, env: herdr.environment });
  } catch {
    herdrExitCleanup?.dispose();
    return piPromptStartFailure(args, deployDir, spawnAttempted);
  }
  let runtimePid = pty.pid;
  const input = supervision.input ?? process.stdin;
  const output = supervision.output ?? process.stdout;
  const outputPath = resolve(deployDir, "pi-output.jsonl");
  const injectedPersist = supervision.persistLine;
  const projector = new PiActivityProjector(opts.deployId, secrets);
  const audit = new PiRedactionAudit(opts.deployId, deployDir);
  const persist = (line: string, path: string): void => injectedPersist ? injectedPersist(line, path, opts.deployId, secrets) : persistLine(line, path, opts.deployId, secrets, projector, audit);
  const appendLog = supervision.appendLog ?? appendFileSync;
  const now = supervision.now ?? Date.now;
  const interruptNow = supervision.interruptNow ?? (() => performance.now());
  const sleep = supervision.sleep ?? ((milliseconds: number) => new Promise<void>((resolveValue) => setTimeout(resolveValue, milliseconds)));
  const setTimer = supervision.setTimeout ?? ((callback: () => void, milliseconds: number) => setTimeout(callback, milliseconds));
  const clearTimer = supervision.clearTimeout ?? ((timeout: NodeJS.Timeout) => clearTimeout(timeout));
  const processExists = supervision.processExists ?? piProcessExists;
  let stdout = ""; let carry = ""; let terminalError = ""; let settled = false; let exited = false; let evidenceFinished = false; let normalExit = false; let rawExitCode: number | undefined; let cleanupPending = false; let cleanupVerified = false; let gracefulExitTimer: NodeJS.Timeout | undefined; let cleanupStatus = 1; let cleanupError: Error | undefined; let processExitObservedAt: number | undefined; let lastInterruptAt: number | undefined; let inputLine = "";
  const previousRaw = input.isTTY ? input.isRaw : undefined;
  const previousFlowing = input.readableFlowing;
  let inputFlowOwned = false;
  let runtimeAdmitted = false;
  const appendForegroundLog = opts.logFile ? (value: string): void => appendLog(opts.logFile!, value, "utf8") : undefined;
  const presentation = new PiStartupPresentation(id, startup);
  const terminalAudit = new StreamingPiRedactionAuditor(audit, "terminal-output", secrets);
  const present = (bytes: Buffer): void => {
    if (bytes.length) deliverToPiSinkThenObserve(bytes.toString("utf8"), (visible) => { output.write(visible); }, (visible) => { terminalAudit.push(visible); });
  };
  const logAudit = opts.logFile ? new StreamingPiRedactionAuditor(audit, "pi-log", secrets) : undefined;

  const completion = new Promise<PiCommandResult>((resolveResult) => {
    const restoreTerminal = (): Error | undefined => {
      const failures: string[] = [];
      try { input.off("data", onInput); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
      try { input.off("end", onInputClosed); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
      try { input.off("close", onInputClosed); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
      try { process.stdout.off("resize", onResize); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
      try { process.off("SIGINT", onSigint); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
      try { if (inputFlowOwned) input.pause(); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
      try { if (input.isTTY && previousRaw !== undefined) input.setRawMode(previousRaw); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
      return failures.length > 0 ? new Error(`terminal-restoration: ${failures.join("; ")}`) : undefined;
    };
    const settle = (status: number | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      if (gracefulExitTimer) clearTimer(gracefulExitTimer);
      const restoreError = restoreTerminal();
      const finalError = error ?? restoreError;
      const finalStatus = finalError && status === 0 ? 1 : status;
      // Keep foreground ownership until the one bounded Herdr stage finishes.
      // Child status and registry finalization remain owned by the existing path.
      void (async () => {
        try {
          if (herdrDeathEvidence) herdrCleanup = await herdrExitCleanup?.afterVerifiedExit(herdrDeathEvidence);
          if (herdrCleanup) {
            // Preserve native uncertainty/request coordinates for reconciliation
            // without adding stdout/stderr or another registry terminal event.
            try {
              appendActivityEvent(createActivityEvent({ deployId: opts.deployId, kind: "text", source: "pi", partType: "herdr_cleanup",
                body: herdrExitCleanupMessage(herdrCleanup), metadata: { ...herdrCleanup } }), resolve(deployDir, "activity.jsonl"));
            } catch { /* Advisory audit persistence cannot prevent settlement. */ }
          }
        } catch { /* Herdr is advisory and cannot rewrite or prevent Pi settlement. */ }
        finally { herdrExitCleanup?.dispose(); }
        const result = { status: finalStatus, stdout, stderr: "", ...(finalError ? { spawnError: finalError } : {}), metadata: { pid: runtimePid, sessionId: id, normalExit, ...(rawExitCode !== undefined ? { rawExitCode } : {}), ...(terminalError ? { terminalError } : {}), ...(cleanupPending ? { cleanupVerified } : {}), ...(herdrCleanup ? { herdrCleanup } : {}) } };
        if (opts.executionPlan?.ticketWorktreeSelection && !supervision.spawnPty && runtimeAdmitted && normalExit && status === 0 && !finalError
          && herdrDeathEvidence === "pty-exit" && input.isTTY && input === process.stdin) foregroundQuit.add(result);
        resolveResult(result);
      })();
    };
    const finishEvidence = (): void => {
      if (evidenceFinished) return;
      evidenceFinished = true;
      present(presentation.close());
      if (carry) { terminalError ||= terminalErrorFromLine(carry, secrets); persist(carry, outputPath); carry = ""; }
      terminalAudit.flush();
      logAudit?.flush();
      const status = readPiTerminalStatus(deployDir);
      if (status) {
        const record = status as unknown as Record<string, unknown>;
        terminalError ||= terminalErrorFromValue(record, secrets);
        persist(JSON.stringify(status), outputPath);
        audit.observe("terminal-status", status, secrets);
      }
    };
    const finishCleanup = (): void => {
      if (settled || !cleanupPending || !exited) return;
      cleanupVerified = true;
      try {
        finishEvidence();
        settle(cleanupStatus, cleanupError);
      } catch (error) {
        settle(1, error instanceof Error ? error : new Error(String(error)));
      }
    };
    const finishExit = (exitCode: number, signal?: number): void => {
      if (settled || exited) return;
      exited = true;
      herdrDeathEvidence ??= "pty-exit";
      normalExit = !cleanupPending && !signal; rawExitCode = exitCode;
      if (cleanupPending) {
        if (exitCode !== 0 && cleanupStatus === 0) {
          cleanupStatus = exitCode;
          cleanupError = new Error(`Pi exited with code ${exitCode || signal || 1}`);
        }
        finishCleanup();
        return;
      }
      try {
        finishEvidence();
        settle(exitCode, exitCode === 0 ? undefined : new Error(`Pi exited with code ${exitCode || signal || 1}`));
      } catch (error) { settle(1, error instanceof Error ? error : new Error(String(error))); }
    };
    const confirmProcessExit = (): boolean => {
      if (pty.pid === undefined) return false;
      let running = true;
      try { running = processExists(pty.pid); } catch { /* an indeterminate probe is not exit evidence */ }
      if (!running) processExitObservedAt ??= now();
      else processExitObservedAt = undefined;
      return !running;
    };
    const monitorProcessExit = async (): Promise<void> => {
      while (!settled && !exited) {
        const processGone = confirmProcessExit();
        if (processGone && processExitObservedAt !== undefined && now() - processExitObservedAt >= FOREGROUND_EXIT_STATUS_GRACE_MS) {
          const terminal = readPiTerminalStatus(deployDir);
          const predatesLaunch = terminal && terminalAtLaunch?.timestamp === terminal.timestamp && terminalAtLaunch.type === terminal.type;
          if (terminal && !predatesLaunch) {
            herdrDeathEvidence = "confirmed-process-gone";
            finishExit(terminal.stopReason === "error" ? 1 : 0);
            return;
          }
          herdrDeathEvidence = "confirmed-process-gone";
          try { finishEvidence(); }
          catch (error) { settle(1, error instanceof Error ? error : new Error(String(error))); return; }
          settle(1, new Error(`process-exit-status-unavailable: Pi process ${pty.pid} exited without a terminal marker or PTY exit status`));
          return;
        }
        await sleep(PROCESS_TREE_POLL);
        // Keep injected/fake clocks from starving input and PTY callbacks.
        await new Promise<void>((resolveValue) => setImmediate(resolveValue));
      }
    };
    const requestCleanup = (status: number, error?: Error): void => {
      if (settled || exited || cleanupPending) return;
      cleanupPending = true; cleanupStatus = status; cleanupError = error;
      if (gracefulExitTimer) { clearTimer(gracefulExitTimer); gracefulExitTimer = undefined; }
      const deadline = now() + PROCESS_TREE_TIMEOUT;
      let killSent = false;
      try { pty.kill("SIGTERM"); } catch { /* onExit remains the authoritative exit confirmation */ }
      finishCleanup();
      if (settled) return;
      void (async () => {
        while (!settled && !exited && now() < deadline) {
          if (!killSent && now() >= deadline - PROCESS_TREE_TIMEOUT + TERM_GRACE) {
            killSent = true;
            try { pty.kill("SIGKILL"); } catch { /* continue waiting for process evidence */ }
          }
          if (!exited) {
            await sleep(Math.min(PROCESS_TREE_POLL, Math.max(1, deadline - now())));
            if (!settled && !exited && confirmProcessExit()) {
              exited = true;
              herdrDeathEvidence = "confirmed-process-gone";
              finishCleanup();
            }
          }
        }
        if (settled) return;
        if (exited) { finishCleanup(); return; }
        cleanupError = new Error(`${cleanupError?.message ?? "Pi cleanup failed"}; PTY child exit was not confirmed before cleanup deadline`);
        settle(cleanupStatus, cleanupError);
      })();
    };
    const requestGracefulExit = (): void => {
      if (settled || exited || cleanupPending || gracefulExitTimer) return;
      gracefulExitTimer = setTimer(() => {
        gracefulExitTimer = undefined;
        requestCleanup(0);
      }, TERM_GRACE);
    };
    const observeQuitCommand = (text: string): boolean => {
      let quit = false;
      for (const character of text) {
        if (character === "\u0003" || character === "\u0015") inputLine = "";
        else if (character === "\b" || character === "\u007f") inputLine = inputLine.slice(0, -1);
        else if (character === "\r" || character === "\n") { quit ||= inputLine === "/quit"; inputLine = ""; }
        else if (character >= " ") inputLine = tail(inputLine + character, 1_024);
      }
      return quit;
    };
    const interrupt = (forwardCancellation: () => void): void => {
      if (settled || cleanupPending) return;
      const interruptedAt = interruptNow();
      if (lastInterruptAt !== undefined && interruptedAt - lastInterruptAt < FOREGROUND_DOUBLE_INTERRUPT_MS) {
        lastInterruptAt = undefined;
        requestCleanup(0);
        return;
      }
      lastInterruptAt = interruptedAt;
      try { forwardCancellation(); }
      catch (error) { requestCleanup(1, error instanceof Error ? error : new Error(String(error))); }
    };
    const onInput = (chunk: Buffer | string): void => {
      if (settled || cleanupPending) return;
      const text = chunk.toString();
      const quit = observeQuitCommand(text);
      const pieces = text.split("\u0003");
      for (let index = 0; index < pieces.length; index += 1) {
        if (settled || cleanupPending) break;
        const piece = pieces[index]!;
        try { if (piece) pty.write(piece); }
        catch (error) { requestCleanup(1, error instanceof Error ? error : new Error(String(error))); break; }
        if (index < pieces.length - 1) interrupt(() => pty.write("\u0003"));
      }
      if (quit) requestGracefulExit();
    };
    const onInputClosed = (): void => requestCleanup(0);
    const onSigint = (): void => interrupt(() => pty.kill("SIGINT"));
    const onResize = (): void => { if (!settled && !cleanupPending) { try { pty.resize(process.stdout.columns ?? 80, process.stdout.rows ?? 24); } catch (error) { requestCleanup(1, error instanceof Error ? error : new Error(String(error))); } } };
    const onData = (chunk: string): void => {
      if (settled || cleanupPending) return;
      try {
        stdout = tail(stdout + chunk, MAX_CAPTURE); carry = tail(carry + chunk, MAX_CARRY);
        present(presentation.push(Buffer.from(chunk, "utf8")));
        deliverToPiSinkThenObserve(chunk, (original) => { appendForegroundLog?.(original); }, (original) => { logAudit?.push(original); });
        const lines = carry.split("\n"); carry = tail(lines.pop() ?? "", MAX_CARRY);
        for (const line of lines) { terminalError ||= terminalErrorFromLine(line, secrets); persist(line, outputPath); }
      } catch (error) { requestCleanup(1, error instanceof Error ? error : new Error(String(error))); }
    };

    try {
      if (input.isTTY) input.setRawMode(true);
      input.on("data", onInput);
      inputFlowOwned = previousFlowing !== true && readableIsFlowing(input);
      input.once("end", onInputClosed); input.once("close", onInputClosed); process.stdout.on("resize", onResize); process.on("SIGINT", onSigint); pty.onData(onData);
      pty.onExit(({ exitCode, signal }) => {
        if (!settled && !exited && journalGate && !dispatchAttempted && !signal && exitCode === SELECTED_GATE_CLOSED) {
          // Use only the real supervisor wait event; the proc/terminal-marker
          // fallback below never confers proof. Recording failure stays unknown.
          try { gateClosure?.settled(); } catch { /* No trusted settlement was recorded. */ }
          finishExit(143); // Keep the pre-admission termination status private to this path.
        } else {
          if (phaseDispatch && journalGate && runtimeAdmitted && !settled && !exited && !signal) {
            // Only the real selected PTY wait can publish this factual result.
            // Monitor/sidecar fallbacks and pre-dispatch closure confer nothing.
            try { phaseDispatch.observeSelectedExit(exitCode); } catch { /* Retain uncertain custody for original-attempt inspection. */ }
          }
          finishExit(exitCode, signal);
        }
      });
      const admit = (pid: number, bindPhaseChild?: () => void): void => {
        if (settled || cleanupPending) throw new Error("Pi startup was cancelled before native child admission");
        runtimePid = pid;
        recordPiReadonlyRoleProcessIdentity(env, opts.deployId, dirname(opts.primerPath), pid);
        opts.onPid?.(pid);
        bindPhaseChild?.();
        // Separate source-containment owner must succeed even after a child is
        // durably bound. Binding the PID does not permit dispatch by itself.
        if (opts.beforeRuntimeStart && opts.beforeRuntimeStart(pid) !== undefined) throw new Error("native runtime-start admission must be synchronous");
      };
      if (selected) {
        void awaitSelectedPiChild(selected, pty.pid, journalGate).then(nativeGate => {
          if (settled || cleanupPending || exited) return;
          if (journalGate) gateClosure = launchBoundary?.bindSelectedGate?.(nativeGate.supervisor, nativeGate.fingerprint);
          admit(nativeGate.pid, phaseDispatch ? () => phaseDispatch.bindStoppedChild(nativeGate.fingerprint, nativeGate.supervisor) : undefined);
          dispatchAttempted = true; // Any release ambiguity is permanently unproven.
          nativeGate.release();
          runtimeAdmitted = true;
        }).catch(error => requestCleanup(1, error instanceof Error ? error : new Error(String(error))));
      } else { admit(pty.pid); gate?.release(); runtimeAdmitted = true; }
      void monitorProcessExit();
    } catch (error) { requestCleanup(1, error instanceof Error ? error : new Error(String(error))); }
  });
  return finishPiPromptLifecycle(finishBrowserLifecycle(completion, env), args, dirname(opts.primerPath));
}
function deliverToPiSinkThenObserve(value: string, sink: (original: string) => void, observe: (original: string) => void): void {
  sink(value);
  try { observe(value); } catch { /* The audit observer is never a delivery or lifecycle gate. */ }
}
function persistLine(line: string, path: string, deployId: string, secrets: string[], projector: PiActivityProjector, audit: PiRedactionAudit): void {
  if (!line.trim()) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${line}\n`);
  audit.observe("pi-output", line, secrets);
  for (const event of projector.observeLine(line)) {
    appendActivityEvent(event, getDeployPaths(deployId).activityLogPath);
    audit.observe("activity", event, secrets);
  }
}
function persistOutput(opts: SpawnOpts, stdout: string, stderr: string, secrets: string[], audit: PiRedactionAudit): Record<string, unknown> {
  const outputPath = resolve(dirname(opts.primerPath), "pi-output.jsonl");
  mkdirSync(dirname(outputPath), { recursive: true });
  const lines = stdout.split("\n").filter(Boolean);
  writeFileSync(outputPath, lines.join("\n") + (stdout ? "\n" : ""), "utf8");
  for (const line of lines) audit.observe("pi-output", line, secrets);
  const projector = new PiActivityProjector(opts.deployId, secrets);
  for (const line of lines) for (const event of projector.observeLine(line)) {
    appendActivityEvent(event, getDeployPaths(opts.deployId).activityLogPath);
    audit.observe("activity", event, secrets);
  }
  if (opts.logFile) {
    const log = stdout + stderr;
    writeFileSync(opts.logFile, log, "utf8");
    audit.observe("pi-log", log, secrets);
  }
  const protocol = new PiToolProtocolInspector();
  for (const line of lines) observeProtocolLine(protocol, line);
  const terminalError = lines.map((line) => terminalErrorFromLine(line, secrets)).find(Boolean) || protocol.diagnostic();
  return terminalError ? { terminalError: tail(terminalError, MAX_STDERR) } : {};
}
function failure(message: string): SpawnResult { return { exitCode: 1, errorMessage: message }; }
function terminalErrorFromLine(line: string, secrets: string[]): string { try { return terminalErrorFromValue(JSON.parse(line) as Record<string, unknown>, secrets); } catch { return ""; } }
function terminalErrorFromValue(value: Record<string, unknown>, _secrets: string[]): string { const stopReason = value.stopReason ?? value.stop_reason; const type = String(value.type ?? value.event ?? value.kind ?? "").toLowerCase(); const hasError = typeof value.error === "string" || typeof value.errorMessage === "string" || typeof value.error_message === "string"; if (stopReason !== "error" && !(hasError && /agent_end|turn_end|session_end|terminal|complete|stop/.test(type))) return ""; return tail(extractText(value) || String(value.error ?? value.errorMessage ?? stopReason), MAX_STDERR); }
function observeProtocolLine(inspector: PiToolProtocolInspector, line: string): void { try { const value = JSON.parse(line) as unknown; if (value && typeof value === "object" && !Array.isArray(value)) inspector.observe(value as Record<string, unknown>); } catch { /* Non-JSON terminal output is not Pi protocol evidence. */ } }
function allowMetadata(raw: Record<string, unknown>): Record<string, unknown> { const metadata: Record<string, unknown> = {}; for (const key of ["type", "event", "kind", "timestamp", "role", "tool", "toolName", "toolCallId", "callId", "args", "isError", "partialResult", "assistantMessageEvent", "partType"]) if (raw[key] !== undefined) metadata[key] = raw[key]; return metadata; }
function toolCallMetadata(assistant: Record<string, unknown> | undefined): Record<string, unknown> { if (!assistant) return {}; const type = String(assistant.type ?? ""); const partial = record(assistant.partial); const content = Array.isArray(partial?.content) ? partial.content : []; const call = type === "toolcall_end" ? record(assistant.toolCall) : type === "toolcall_start" ? content.map((item) => record(item)).find((item) => item?.type === "toolCall") : undefined; return { ...(assistant.contentIndex !== undefined ? { contentIndex: assistant.contentIndex } : {}), ...(call?.id !== undefined ? { toolCallId: call.id } : {}), ...(call?.name !== undefined ? { toolName: call.name } : {}), ...(call?.arguments !== undefined ? { args: call.arguments } : {}) }; }
function record(value: unknown): Record<string, unknown> | undefined { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function extractText(raw: Record<string, unknown>): string { const values = [raw.text, raw.body, raw.content, raw.message, raw.result, raw.partialResult, raw.assistantMessageEvent, raw.toolName, raw.args]; for (const value of values) { if (typeof value === "string") return value; if (Array.isArray(value)) { const text = value.map((item) => typeof item === "string" ? item : item && typeof item === "object" ? extractText(item as Record<string, unknown>) : "").filter(Boolean).join(" "); if (text) return text; } if (value && typeof value === "object") { const nested = extractText(value as Record<string, unknown>); if (nested) return nested; } } return ""; }
function tail(value: string, max: number): string { return value.length > max ? value.slice(-max) : value; }
function basename(path: string): string { return path.split(/[\\/]/).filter(Boolean).at(-1) ?? "unknown"; }
export function probePiVersion(cwd: string, env: NodeJS.ProcessEnv, timeout = PI_VERSION_TIMEOUT_MS): Promise<string> {
  return new Promise<string>((resolveValue, rejectValue) => {
    const selected = resolveSelectedPiLaunch();
    const child = spawn(selected?.entryFile ?? "pi", ["--version"], { cwd,
      env: selected ? selectedPiEnvironment(selected, piRegistryEnvironment(env)) : env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectValue(error); else resolveValue(stdout.trim());
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* process already exited */ }
      finish(selected ? selectedPiLaunchError("incompatible") : new Error(`Pi version probe timed out after ${timeout}ms.`));
    }, timeout);
    child.stdout?.on("data", (chunk: Buffer) => { stdout = tail(stdout + chunk.toString("utf8"), MAX_CAPTURE); });
    child.once("error", (error) => finish(selected ? selectedPiLaunchError("invalid") : new Error(`Pi is unavailable: ${error.message}. Install Pi 0.84.4 or later and ensure 'pi' is on PATH.`)));
    child.once("close", (code) => finish(selected
      ? code === 0 && stdout.trim() === selected.piVersion ? undefined : selectedPiLaunchError("incompatible")
      : code === 0 ? undefined : new Error(`Pi version probe failed with exit code ${code ?? 1}.`)));
  });
}
async function bounded<T>(value: T | Promise<T>, timeout: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolveValue, rejectValue) => {
    const timer = setTimeout(() => rejectValue(new Error(timeoutMessage)), timeout);
    void Promise.resolve(value).then((result) => { clearTimeout(timer); resolveValue(result); }, (error: unknown) => { clearTimeout(timer); rejectValue(error); });
  });
}
function processGroupGone(pid: number): boolean { try { process.kill(-pid, 0); return false; } catch { return true; } }
function piProcessExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
