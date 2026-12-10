import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getRegistryDbPath, getSkillsDir } from "../paths.js";
import { getBranchPattern, loadRepoEntry, resolveRepoExecutionPath } from "../repos.js";
import { TicketStore } from "../tickets/store.js";
import type { DeployMode, RuntimeName, SkillEntry, TeamConfig } from "../types.js";
import { assertDeployResumeMode, DeployModeSelectionError, isPlainInteractiveMode, resolveDeployMode, type DeployRequest } from "./control.js";
import { assertMatchingRuntime, assertSupportedRuntime } from "./runtime-config.js";
import { validateReviewCheckoutCorrelationEvidence, type ReviewCheckoutCorrelationEvidence } from "./correlation.js";
import { resolveRepositoryAdmissionEvidence } from "./repository-admission.js";
import type { RepositoryAdmissionEvidence, RepositoryAdmissionOperation, RepositoryBranchTransitionPolicy, RepositoryGitSnapshot } from "./repository-admission.js";
import type { PaEnvKey } from "../primer/index.js";
import type { DeploymentInvocationChannel } from "./rogue-one.js";
import { generalModeConflict, resolveSessionKind, SessionDeclarationError } from "./session-kind.js";
import { assertRuntimeCapabilities, supportsTicketWorktree } from "./runtime-profile.js";

export interface ExecutionPlanSkill {
  name: string;
  injectAs: SkillEntry["inject-as"];
  path: string;
}

export interface ExecutionPlanLifecycle {
  deploymentId: string;
  deploymentDir: string;
  activityLogPath: string;
  registryDbPath: string;
  terminalMarker: string;
}

export interface TreehouseLaunchEvidence {
  readonly authority: "orchestrator" | "parented-implement" | "standalone-implement";
  readonly parentDeploymentId?: string;
  readonly ticket: string;
  readonly path: string;
  readonly leaseId: string;
  readonly leaseHolder: string;
  readonly branch: string;
  readonly branchState: "materialized";
  /** Absent only for legacy linked-branch evidence with an unknown historical base. */
  readonly baseSha?: string;
  readonly headSha: string;
  readonly ticketSlotId: string;
  readonly repositoryPermit: 1 | 2 | 3 | 4;
}

/** Read-only authenticated selection; never builder launch or return authority. */
export interface TicketWorktreeSelectionEvidence {
  readonly repoKey: string;
  readonly repoRoot: string;
  readonly ticket: string;
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly leaseId: string;
  readonly leaseHolder: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly headSha: string;
}

/** Selection evidence only: not builder authority, capacity, or a review reservation. */
export interface ReviewCheckoutEvidence extends ReviewCheckoutCorrelationEvidence {
  readonly repositoryGitDir: string;
  readonly repositoryGitCommonDir: string;
  readonly gitSnapshot: RepositoryGitSnapshot;
}

export type ExecutionPlanEnvironmentKey = PaEnvKey | "PA_REPO_ROOT";

export interface ExecutionPlan {
  readonly runtime: RuntimeName;
  readonly team: string;
  readonly mode: string;
  readonly repoKey: string;
  /** Registered primary repository root. Linked-worktree launches keep this separate from execution-scoped PA_REPO. */
  readonly repoRoot: string;
  /** Exact physical root selected for project and runtime operations. */
  readonly worktreeRoot: string;
  readonly repositoryCwd: string;
  readonly repositoryGitDir: string;
  readonly repositoryGitCommonDir: string;
  readonly repositoryKind: "primary" | "linked";
  readonly memoryDocumentRoot: string;
  readonly repositoryAdmission: RepositoryAdmissionEvidence;
  readonly treehouse?: TreehouseLaunchEvidence;
  readonly ticketWorktreeSelection?: TicketWorktreeSelectionEvidence;
  readonly modeCapabilityBinding?: import("../mode-capabilities.js").ModeCapabilityBinding;
  readonly reviewCheckout?: ReviewCheckoutEvidence;
  /** Bare Builder Implement (PAP-406): this deployment holds the checkout's single-writer lease. */
  readonly builderWriterLeaseOwner?: string;
  readonly rogue_one?: true;
  readonly invocation_channel?: DeploymentInvocationChannel;
  readonly ticket?: string;
  readonly ticketRequired: boolean;
  readonly objective: string;
  readonly userObjectiveOverride?: string;
  readonly skills: readonly ExecutionPlanSkill[];
  readonly memoryDocuments: readonly string[];
  readonly environment: Readonly<Partial<Record<ExecutionPlanEnvironmentKey, string>>>;
  readonly timeoutSeconds: number;
  readonly provider?: string;
  readonly model?: string;
  readonly trustedExtension?: string;
  readonly lifecycle: Readonly<ExecutionPlanLifecycle>;
}

export interface ResolveExecutionPlanOptions {
  request: DeployRequest;
  teamConfig: TeamConfig;
  mode?: DeployMode;
  runtime: RuntimeName;
  deploymentId: string;
  deploymentDir: string;
  activityLogPath: string;
  environment: Partial<Record<PaEnvKey, string>>;
  timeoutSeconds: number;
  skillsDir?: string;
  registryDbPath?: string;
  trustedExtensionPath?: string;
  cwd?: string;
  captureRepositoryGitSnapshot?: (canonicalRepoRoot: string) => RepositoryGitSnapshot;
  observeRepositoryAdmissionOperation?: (operation: RepositoryAdmissionOperation) => void;
  /** Runtime-authenticated direct-parent context; not user request authority. */
  allowDirtyInheritedBorrow?: boolean;
  /** Trusted PPA-only evidence established before immutable planning. */
  treehouse?: TreehouseLaunchEvidence;
  /** Authenticated by the PPA CLI adapter, not accepted from the Agent API. */
  ticketWorktreeSelection?: TicketWorktreeSelectionEvidence;
  modeCapabilityBinding?: import("../mode-capabilities.js").ModeCapabilityBinding;
  reviewCheckout?: ReviewCheckoutEvidence;
  /** Trusted PPA planner only, after reading the exact retained Analyst run. */
  analystManagerObservation?: true;
  /** Set by Builder session admission after it took the checkout's writer lease for this deployment. */
  builderWriterLease?: true;
}

import { READONLY_DOCUMENT_PROFILE, hasModeResources, ModeCapabilityError, modeCapabilityRouteMatches, parseModeCapabilityBinding } from "../mode-capabilities.js";

export function withAuthoritativeRepositoryAdmission(
  plan: ExecutionPlan,
  gitSnapshot: RepositoryGitSnapshot,
  approvedMutationPaths?: readonly string[],
): ExecutionPlan {
  const repositoryAdmission = Object.freeze({
    ...plan.repositoryAdmission,
    gitSnapshot: Object.freeze({ ...gitSnapshot }),
    ...(approvedMutationPaths ? { approvedMutationPaths: Object.freeze([...approvedMutationPaths]) } : {}),
  });
  return Object.freeze({ ...plan, repositoryAdmission });
}

export function resolveExecutionPlan(options: ResolveExecutionPlanOptions): ExecutionPlan {
  assertSupportedRuntime(options.runtime);
  if (options.request.runtime !== undefined) assertMatchingRuntime(options.request.runtime, options.runtime);
  const mode = resolveDeployMode(options.teamConfig, options.request.mode);
  const rogueOne = resolveSessionKind(options.teamConfig, mode).kind === "general";
  if (rogueOne && (options.request.team !== options.teamConfig.name || options.treehouse || options.reviewCheckout
    || options.allowDirtyInheritedBorrow || options.analystManagerObservation || options.modeCapabilityBinding || options.builderWriterLease)) throw new DeployModeSelectionError("execution plan");
  if (rogueOne) {
    const conflict = generalModeConflict(mode!);
    if (conflict) throw new SessionDeclarationError(conflict);
  }
  assertRuntimeCapabilities(options.runtime, mode?.requires);
  if (options.mode !== undefined && options.mode.id !== mode?.id) {
    throw new DeployModeSelectionError("execution plan");
  }
  const plainPrior = assertDeployResumeMode(options.teamConfig, options.request.resume, options.request.ticketWorktree && !rogueOne ? undefined : mode);
  const modeName = mode?.id ?? "default";
  const invocationChannel: DeploymentInvocationChannel = options.request.invocationChannel ?? "cli";
  const capabilityBinding = options.modeCapabilityBinding ? parseModeCapabilityBinding(options.modeCapabilityBinding) : undefined;
  const readonlyProfile = mode?.document_profile === READONLY_DOCUMENT_PROFILE;
  const managerObservation = options.analystManagerObservation === true;
  const plainInteractive = !managerObservation && !rogueOne && isPlainInteractiveMode(mode) && !options.request.ticketWorktree && !options.treehouse && !options.reviewCheckout && !options.ticketWorktreeSelection;
  if (options.teamConfig.deploy_modes?.some(entry => entry.document_profile === READONLY_DOCUMENT_PROFILE) && !readonlyProfile) throw new ModeCapabilityError("CAPABILITY_PROFILE");
  if (readonlyProfile && (rogueOne || capabilityBinding?.schemaVersion !== "pa-mode-capability-binding/v3" || options.request.force || options.allowDirtyInheritedBorrow
    || options.runtime !== "pi" || !modeCapabilityRouteMatches(capabilityBinding, options.teamConfig.name, modeName))) throw new ModeCapabilityError("CAPABILITY_PROFILE");
  if (!readonlyProfile && !plainInteractive && (options.request.team === "analyst" || options.teamConfig.name === "analyst")
    && (!capabilityBinding || capabilityBinding.schemaVersion !== "pa-mode-capability-binding/v2" || options.request.team !== "analyst"
      || options.runtime !== "pi" || !modeCapabilityRouteMatches(capabilityBinding, options.teamConfig.name, modeName))) throw new ModeCapabilityError("CAPABILITY_PROFILE");
  const repository = resolveRepoExecutionPath(options.request.repo, options.cwd ?? process.cwd(), {
    allowLinkedWorktreeCwd: options.request.repo === undefined,
  });
  if (plainPrior && (plainPrior.runtime !== options.runtime || plainPrior.repo_root !== repository.repoRoot
    || plainPrior.worktree_root !== repository.worktreeRoot || (plainPrior.ticket_id || undefined) !== options.request.ticket)) {
    throw new DeployModeSelectionError("execution plan");
  }
  // Setup is an administrative, ticketless primary-root route. It never
  // borrows builder custody or receives a general source-write role. Actual
  // candidate writes still require native process/registry authentication and
  // the existing repository/capacity owners.
  if ((options.teamConfig.name === "repo-setup" || options.request.team === "repo-setup") && (rogueOne || options.teamConfig.name !== "repo-setup" || options.request.team !== "repo-setup" || options.runtime !== "pi" || modeName !== "setup"
    || mode?.require_ticket || options.request.ticket || options.request.ticketWorktree || options.request.background || options.request.resume
    || options.request.force || options.request.objective !== undefined || invocationChannel !== "cli" || repository.worktreeKind !== "primary"
    || options.treehouse || options.ticketWorktreeSelection || options.reviewCheckout)) {
    throw new Error("repo-setup requires the Pi/PPA CLI setup mode, registered primary root and canonical objective; ticket, builder/review custody, override, background, resume and force are unsupported");
  }
  if (managerObservation && (options.runtime !== "pi" || options.teamConfig.name !== "builder" || options.request.team !== "builder"
    || modeName !== "manager" || !options.request.ticket || options.request.resume || options.request.background || options.request.force
    || options.allowDirtyInheritedBorrow || options.request.ticketWorktree || options.treehouse || options.ticketWorktreeSelection
    || options.reviewCheckout || capabilityBinding || repository.worktreeKind !== "primary")) throw new ModeCapabilityError("CAPABILITY_PROFILE");
  const skillsDir = hasModeResources(capabilityBinding) ? resolve(capabilityBinding.configRoot, "skills/global") : options.skillsDir ?? getSkillsDir();
  // V3 skill bodies (including references) are captured in the primer. Do not
  // hand mutable paths to Pi's independent skill loader; the adapter is unchanged.
  const skills = (readonlyProfile ? [] : mode?.skills ?? []).map((skill) => {
    const resource = `skills/global/${skill.name}/SKILL.md`;
    const path = capabilityBinding?.schemaVersion === "pa-mode-capability-binding/v2" ? resolve(capabilityBinding.configRoot, resource) : resolve(skillsDir, skill.name, "SKILL.md");
    if (capabilityBinding?.schemaVersion === "pa-mode-capability-binding/v2" ? !capabilityBinding.resources.some(file => file.path === resource) : !existsSync(path)) {
      throw new Error(`Missing selected PA skill: team '${options.teamConfig.name}', mode '${modeName}', skill '${skill.name}', attempted path '${path}'.`);
    }
    return Object.freeze({ name: skill.name, injectAs: skill["inject-as"], path });
  });
  const ticketRequired = !rogueOne && !plainInteractive && mode?.require_ticket === true;
  if (ticketRequired && !options.request.ticket) {
    throw new Error(`Ticket is required for team '${options.teamConfig.name}', mode '${modeName}'.`);
  }
  const branchTransitionPolicy = !managerObservation && !rogueOne && !plainInteractive && options.runtime === "pi" && options.request.ticket
    ? resolveBranchTransitionPolicy(repository.repo, options.request.ticket)
    : undefined;
  const piManager = options.runtime === "pi" && options.teamConfig.name === "builder" && modeName === "manager";
  const repositoryAdmission = resolveRepositoryAdmissionEvidence({
    // Coordination must never acquire a canonical source mutation lease; neither
    // does the PAP-397 manager observation or a read-only document profile.
    team: readonlyProfile || managerObservation || piManager ? "requirements" : options.teamConfig.name,
    mode: readonlyProfile ? "analyze" : modeName,
    canonicalRepoKey: repository.repoKey,
    canonicalRepoRoot: repository.repoRoot,
    worktreeRoot: repository.worktreeRoot,
    runtime: options.runtime,
    plainInteractive,
    generalSession: rogueOne,
    ...(plainInteractive && options.builderWriterLease ? { ownWriterLeaseDeploymentId: options.deploymentId } : {}),
    background: options.request.background,
    dryRun: options.request.dryRun,
    force: options.request.force,
    ...(options.request.ticket ? { ticket: options.request.ticket } : {}),
    ...(options.captureRepositoryGitSnapshot ? { captureGitSnapshot: options.captureRepositoryGitSnapshot } : {}),
    ...(options.observeRepositoryAdmissionOperation ? { observeOperation: options.observeRepositoryAdmissionOperation } : {}),
    ...(options.allowDirtyInheritedBorrow ? { allowDirtyInheritedBorrow: true } : {}),
    ...(branchTransitionPolicy ? { branchTransitionPolicy } : {}),
  });
  if (options.treehouse) {
    const evidence = options.treehouse;
    const snapshot = repositoryAdmission.gitSnapshot;
    if (repository.worktreeKind !== "linked"
      || evidence.path !== repository.worktreeRoot
      || options.request.ticket === undefined
      || evidence.ticket !== options.request.ticket
      || evidence.leaseHolder !== `pa:${repository.repoKey}:${options.request.ticket}`
      || evidence.ticketSlotId !== `pa:${repository.repoKey}:${options.request.ticket}`
      || evidence.branchState !== "materialized"
      || (evidence.authority === "parented-implement") !== Boolean(evidence.parentDeploymentId)
      || !snapshot
      || snapshot.branch !== evidence.branch
      || snapshot.head !== evidence.headSha
      || (evidence.baseSha !== undefined && !/^[0-9a-f]{40}$/.test(evidence.baseSha))
      || !/^[0-9a-f]{40}$/.test(evidence.headSha)
      || ![1, 2, 3, 4].includes(evidence.repositoryPermit)) {
      throw new Error("execution-plan: trusted Treehouse lease, branch, slot, permit, and authenticated Git snapshot must agree exactly");
    }
  }
  if (options.request.ticketWorktree !== Boolean(options.ticketWorktreeSelection) && (options.request.ticketWorktree || options.ticketWorktreeSelection)) {
    throw new Error("execution-plan: ticket-worktree intent requires authenticated selection evidence");
  }
  if (options.ticketWorktreeSelection) {
    const evidence = options.ticketWorktreeSelection;
    if (!supportsTicketWorktree(options.runtime) || invocationChannel !== "cli" || options.treehouse
      || options.teamConfig.name === "builder" || (options.runtime === "claudecode" && (options.request.resume || options.request.background || options.request.force || !isPlainInteractiveMode(mode)))
      || repositoryAdmission.access === "exclusive-builder" || repositoryAdmission.ownershipIntent !== "none"
      || repository.worktreeKind !== "linked" || evidence.repoKey !== repository.repoKey
      || evidence.repoRoot !== repository.repoRoot || evidence.worktreeRoot !== repository.worktreeRoot
      || evidence.gitDir !== repository.gitDir || evidence.gitCommonDir !== repository.gitCommonDir
      || !options.request.ticket || evidence.ticket !== options.request.ticket
      || evidence.leaseHolder !== `pa:${repository.repoKey}:${options.request.ticket}` || !evidence.leaseId
      || !evidence.branch || !/^[0-9a-f]{40}$/.test(evidence.baseSha) || !/^[0-9a-f]{40}$/.test(evidence.headSha)) {
      throw new Error("execution-plan: selection-only evidence and authenticated canonical/runtime identity must agree without builder authority");
    }
  }
  if (options.reviewCheckout) {
    const { repositoryGitDir, repositoryGitCommonDir, gitSnapshot, ...identity } = options.reviewCheckout;
    const review = validateReviewCheckoutCorrelationEvidence(identity);
    if (options.runtime !== "pi" || options.teamConfig.name !== "requirements" || modeName !== "review-auto"
      || options.treehouse || options.request.ticket !== review.ticket || repository.repoKey !== review.repoKey
      || repository.repoRoot !== review.repoRoot || repository.worktreeRoot !== review.worktreeRoot
      || repository.worktreeKind !== "linked" || repository.gitDir !== repositoryGitDir || repository.gitCommonDir !== repositoryGitCommonDir
      || gitSnapshot.head !== review.featureSha || gitSnapshot.branch !== review.branch || gitSnapshot.statusPorcelainV2Base64 !== "") {
      throw new Error("execution-plan: protected review checkout identity does not match immutable execution roots");
    }
  }
  const lifecycle = Object.freeze({
    deploymentId: options.deploymentId,
    deploymentDir: options.deploymentDir,
    activityLogPath: options.activityLogPath,
    registryDbPath: options.registryDbPath ?? getRegistryDbPath(),
    terminalMarker: resolve(options.deploymentDir, "terminal.json"),
  });
  if (options.modeCapabilityBinding && (options.runtime !== "pi" || !modeCapabilityRouteMatches(options.modeCapabilityBinding, options.teamConfig.name, modeName) || options.request.team !== options.teamConfig.name || options.request.resume || options.request.background || options.treehouse || options.ticketWorktreeSelection || options.reviewCheckout || options.mode?.document_profile !== options.modeCapabilityBinding.profile || JSON.stringify(options.mode.capability_policy) !== JSON.stringify(options.modeCapabilityBinding.policy))) throw new Error("capability selection requires its authenticated fresh Pi document route");
  if (hasModeResources(capabilityBinding) && (capabilityBinding.repoKey !== repository.repoKey || repository.worktreeKind !== "primary"
    || !modeCapabilityRouteMatches(capabilityBinding, options.environment.PA_TEAM, options.environment.PA_MODE))) throw new ModeCapabilityError("CAPABILITY_BINDING");
  return Object.freeze({
    runtime: options.runtime,
    team: options.teamConfig.name,
    mode: modeName,
    repoKey: repository.repoKey,
    repoRoot: repository.repoRoot,
    worktreeRoot: repository.worktreeRoot,
    repositoryCwd: repository.repositoryCwd,
    repositoryGitDir: repository.gitDir,
    repositoryGitCommonDir: repository.gitCommonDir,
    repositoryKind: repository.worktreeKind,
    memoryDocumentRoot: repository.worktreeRoot,
    repositoryAdmission,
    ...(options.treehouse ? { treehouse: Object.freeze({ ...options.treehouse }) } : {}),
    ...(options.ticketWorktreeSelection ? { ticketWorktreeSelection: Object.freeze({ ...options.ticketWorktreeSelection }) } : {}),
    ...(options.reviewCheckout ? { reviewCheckout: Object.freeze({ ...options.reviewCheckout }) } : {}),
    ...(plainInteractive && options.builderWriterLease ? { builderWriterLeaseOwner: options.deploymentId } : {}),
    ...(options.modeCapabilityBinding ? { modeCapabilityBinding: parseModeCapabilityBinding(options.modeCapabilityBinding) } : {}),
    // Channel is launch evidence for every route, not a session capability.
    // In particular, setup must retain the CLI owner's channel in its immutable
    // started event; the native consumer must never infer it from a null row.
    invocation_channel: invocationChannel,
    ...(rogueOne ? { rogue_one: true as const } : {}),
    ...(options.request.ticket ? { ticket: options.request.ticket } : {}),
    ticketRequired,
    objective: options.request.objective ?? mode?.objective ?? options.teamConfig.objective,
    ...(options.request.objective ? { userObjectiveOverride: options.request.objective } : {}),
    skills: Object.freeze(skills),
    memoryDocuments: Object.freeze([
      ...(options.teamConfig.global_docs ?? []),
      ...(mode?.global_docs ?? []),
      ...(mode?.project_guides?.[repository.repoKey] ?? []),
    ]),
    environment: Object.freeze({
      ...options.environment,
      PA_MAX_RUNTIME: String(options.timeoutSeconds),
      PA_REPO: repository.worktreeRoot,
      PA_WORKTREE_ROOT: repository.worktreeRoot,
      PA_REPO_ROOT: repository.repoRoot,
      ...(options.treehouse ? {
        PA_TREEHOUSE_LEASE_ID: options.treehouse.leaseId,
        PA_TREEHOUSE_LEASE_HOLDER: options.treehouse.leaseHolder,
        PA_TICKET_SLOT: options.treehouse.ticketSlotId,
        PA_REPOSITORY_PERMIT: String(options.treehouse.repositoryPermit),
      } : {}),
      ...(options.ticketWorktreeSelection ? {
        PA_TREEHOUSE_LEASE_ID: "", PA_TREEHOUSE_LEASE_HOLDER: "", PA_TICKET_SLOT: "", PA_REPOSITORY_PERMIT: "",
      } : {}),
      ...(options.reviewCheckout ? {
        PA_TREEHOUSE_LEASE_ID: options.reviewCheckout.leaseId,
        PA_TREEHOUSE_LEASE_HOLDER: options.reviewCheckout.leaseHolder,
      } : {}),
      ...(rogueOne ? { PA_TEAM: options.teamConfig.name, PA_MODE: modeName, PA_ROGUE_ONE: "1" } : {}),
    }),
    timeoutSeconds: options.timeoutSeconds,
    ...(options.request.provider ? { provider: options.request.provider } : {}),
    ...(options.request.model ? { model: options.request.model } : {}),
    ...(options.trustedExtensionPath ? { trustedExtension: options.trustedExtensionPath } : {}),
    lifecycle,
  });
}

function resolveBranchTransitionPolicy(executionRepo: ReturnType<typeof resolveRepoExecutionPath>["repo"], ticketId: string): RepositoryBranchTransitionPolicy | undefined {
  const ticket = new TicketStore().get(ticketId);
  if (!ticket) return undefined;
  const ticketRepo = loadRepoEntry(ticket.project);
  if (!ticketRepo) return undefined;
  return Object.freeze({
    developBranch: executionRepo.developBranch ?? "develop",
    executionFeatureBranchPattern: getBranchPattern(executionRepo),
    ticketProject: ticket.project,
    ticketFeatureBranchPattern: getBranchPattern(ticketRepo),
  });
}
