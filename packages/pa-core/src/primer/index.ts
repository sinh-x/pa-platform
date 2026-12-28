import { TeamCompositionError } from "./team-errors.js";
import { lexer } from "marked";
import { teamSection, checkTeamBoundary, nestTeamHeadings } from "./team-markdown.js";
import { renderTrackedStartup, type TrackedPrimerProjection } from "./tracked-startup.js";
import { captureTeamInstruction } from "../teams/team-instruction.js";
import { existsSync, realpathSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseTeamYamlContent } from "../yaml-parser.js";
import type { TeamInstruction } from "../teams/team-instruction.js";
import { agentSkillResource } from "../teams/index.js";
import { digest } from "../workflows/contracts.js";
import { resolve } from "node:path";
import type { WorkflowPrimerView } from "../workflows/public.js";
import { TEMPLATE_TOOL_REFERENCE } from "../templates/reference.js";
import { READONLY_DOCUMENT_PROFILE, MODE_CAPABILITY_PROFILE, ModeCapabilityError, modeCapabilityRouteMatches, parseModeCapabilityPolicy, selectedCapabilityTools, type ModeResourceSnapshot } from "../mode-capabilities.js";
import { getDeploymentDir, getPlatformHomeDir, getSkillsDir } from "../paths.js";
import { selectedPrimerBudget, SELECTED_PRIMER_BUDGET_PATH, SELECTED_RESOURCE_PREFIX } from "../selected-mode-resources.js";
import { DEPLOYMENT_ID_PATTERN, MAX_DEPLOYMENT_CORRELATION_PATH_CHARS } from "../deploy/correlation.js";
import { resolveRepoExecutionPath } from "../repos.js";
import type { DeployMode, RuntimeName, SkillEntry, TeamConfig } from "../types.js";
import { assertSupportedRuntime } from "../deploy/runtime-config.js";
import { isPlainInteractiveMode } from "../deploy/control.js";
import type { RepositoryAdmissionEvidence } from "../deploy/repository-admission.js";
import type { TicketWorktreeSelectionEvidence, TreehouseLaunchEvidence } from "../deploy/plan.js";
import type { ToolReference } from "../runtime-api/types.js";
import { rogueOneAuditNotice, type DeploymentInvocationChannel } from "../deploy/rogue-one.js";

export interface PrimerRepositoryContext {
  repoKey: string;
  /** Registered primary trust anchor. */
  repoRoot: string;
  /** Exact project/runtime execution root; defaults to repoRoot. */
  worktreeRoot?: string;
}

export interface GeneratePrimerOptions {
  runtime: RuntimeName;
  teamConfig: TeamConfig;
  tracked?: boolean;
  teamInstruction?: TeamInstruction;
  onTeamSection?: (section: string) => void;
  /** Internal tracked-only data view. Never supplied by managed admission. */
  trackedProjection?: TrackedPrimerProjection;
  mode?: string;
  objective?: string;
  resolveFile?: (relativePath: string) => string | undefined;
  /** Launcher-supplied substitutions, not caller authentication or output admission. */
  templateVars?: Record<string, string>;
  skillsDir?: string;
  extraInstructions?: string;
  /** Final launcher text that can quote the operator. Never adapted or read as repository context. */
  literalContext?: string;
  repository?: PrimerRepositoryContext;
  repositoryAdmission?: RepositoryAdmissionEvidence;
  treehouse?: TreehouseLaunchEvidence;
  ticketWorktreeSelection?: TicketWorktreeSelectionEvidence;
  toolReference?: ToolReference;
  rogueOne?: boolean;
  /** Verified native content projection; not a capability or admission grant. */
  rogueOneConfig?: { root: string; read(relative: string): string };
  invocationChannel?: DeploymentInvocationChannel;
  /** Derived pinned registry projection, never request/environment authority. Pi only. */
  workflow?: WorkflowPrimerView;
  /** Native fresh document route projection, not model/env authority. */
  requirementsDocument?: boolean;
  /** Native verified projection of the original journal resources, not a selector. */
  configResourceRoot?: string;
  /** V2 native owner capture; never a resolver into current or retained filesystem content. */
  modeResources?: ModeResourceSnapshot;
  /** Bare Builder session (PAP-406): approved-plan references and, for Manager, its working rules. */
  builderSession?: BuilderPrimerContext;
}

export interface BuilderPrimerContext {
  readonly mode: "implement" | "manager";
  readonly ticket?: string;
  /** Analysis packages and reports attached to the ticket; empty when none. */
  readonly planReferences: ReadonlyArray<{ readonly path: string; readonly type?: string; readonly primary?: boolean }>;
}

export const NO_APPROVED_PLAN_SENTENCE = "No approved plan is attached to this ticket.";

/** References only: the plan is read from its files, never copied into the primer. */
export function renderBuilderSessionBlocks(context: BuilderPrimerContext, runtime: RuntimeName): string {
  const lines = ["## Approved plan"];
  if (context.planReferences.length === 0) lines.push(NO_APPROVED_PLAN_SENTENCE, "Ask Sinh which plan to follow before changing repository files.");
  else {
    lines.push(`These documents are attached to ${context.ticket ?? "the ticket"}. Read them before you start. When several revisions of a package are listed, the ticket comments say which one is approved.`);
    for (const reference of context.planReferences) {
      const kind = /analysis-package\.json$/.test(reference.path) ? "Analysis package" : "Report";
      lines.push(`- ${kind}${reference.primary ? " (primary)" : ""}: ${reference.path}`);
    }
  }
  if (context.mode === "manager") {
    const delegate = runtime === "pi" ? "the `pa_delegate` tool" : "`cpa delegate` in the shell";
    const claim = runtime === "pi" ? "the `pa_builder_writer` tool with action `claim`" : "`cpa builder-writer claim` in the shell";
    const release = runtime === "pi" ? "`pa_builder_writer` with action `release`" : "`cpa builder-writer release`";
    lines.push("", "## Manager working rules",
      `Delegate by default: when repository files must change, call ${delegate}. It prints one launch command and starts nothing; ask Sinh to run it in another terminal. That starts an Implement session in the ticket checkout.`,
      `You may do the implementation yourself when that is the better choice. First take the ticket checkout's single-writer lease with ${claim}. It returns the checkout path. While you hold the claim you may write and commit only inside that checkout, and no Implement session can start for this ticket. Give the lease back with ${release} when you are done.`,
      "A write guard refuses your writes into any registered repository checkout, including the canonical checkout you started in, with code REPOSITORY_WRITE_GUARD. It covers file-write tools and recognisable shell writes. It is a guardrail, not confinement: do not use other programs to get around it.",
      "Reads, `git status`, `git log` and `git diff` are always allowed, and so are files under this deployment's own directory.");
  }
  return lines.join("\n");
}

export function generatePrimer(options: GeneratePrimerOptions): string {
  assertSupportedRuntime(options.runtime);
  const launchVars = options.templateVars ?? {};
  if (options.rogueOne) options = { ...options, templateVars: { ...options.teamConfig.variables, ...options.templateVars } };
  const mode = selectMode(options.teamConfig, options.mode);
  // Source/report composition grants no native authority. Require V2 capture
  // only for explicit native Analyst composition; production launch admission
  // remains independently fail-closed in the launcher/execution-plan owners.
  if (options.modeResources || (options.teamConfig.name === "analyst" && options.requirementsDocument) || mode?.document_profile === READONLY_DOCUMENT_PROFILE && options.requirementsDocument) {
    const resources = options.modeResources, binding = resources?.binding;
    if (!resources || !binding || options.runtime !== "pi" || !options.requirementsDocument || options.workflow
      || !modeCapabilityRouteMatches(binding, options.teamConfig.name, mode?.id) || binding.repoKey !== options.repository?.repoKey
      || !isDeepStrictEqual(parseTeamYamlContent(resources.read(binding.resourcePath)), options.teamConfig)
      || !isDeepStrictEqual(mode?.capability_policy, binding.policy)) throw new ModeCapabilityError("CAPABILITY_BINDING");
  }
  const projection = options.trackedProjection;
  if (projection && (!options.tracked || options.workflow || options.modeResources || options.rogueOneConfig)) throw new TeamCompositionError("conflict");
  const budget = options.modeResources ? selectedPrimerBudget(options.modeResources) : undefined;
  const emitted = budget === undefined && !options.rogueOneConfig && !projection ? undefined : new Set<string>([mode?.objective ?? options.teamConfig.objective]);
  const skillsDir = options.modeResources ? resolve(options.modeResources.binding.configRoot, "skills/global") : options.skillsDir ?? getSkillsDir();
  const setup = options.runtime === "pi" && options.teamConfig.name === "repo-setup" && mode?.id === "setup";
  const document = options.runtime === "pi" && options.requirementsDocument === true && !options.workflow && (options.modeResources ? modeCapabilityRouteMatches(options.modeResources.binding, options.teamConfig.name, mode?.id) : options.teamConfig.name === "requirements" && mode?.id === "analyze");
  const toolReference = setup ? REPO_SETUP_TOOL_REFERENCE : demoteAuthoritativeAdditionalInstructionsHeading(adaptContentForRuntime(options.toolReference?.markdown ?? defaultToolReference(options.runtime), options.runtime));
  const adaptedExtraInstructions = options.extraInstructions ? adaptContentForRuntime(options.extraInstructions, options.runtime) : undefined;
  const repository = options.repository ?? resolvePrimerRepositoryContext(adaptedExtraInstructions);
  const content = composeTeam(options, mode, repository?.repoKey, RUNTIME_ADAPTER[options.runtime], {
    instructionVars: launchVars,
    objective(text) {
      if (options.tracked && (!text.trim() || (mode?.objective?.endsWith(".md") && text === mode.objective))) throw new TeamCompositionError("role");
      return demoteAuthoritativeAdditionalInstructionsHeading(adaptContentForRuntime(text, options.runtime));
    },
    description: demoteAuthoritativeAdditionalInstructionsHeading,
    context: options.rogueOne && options.teamConfig.context ? adaptContentForRuntime(demoteAuthoritativeAdditionalInstructionsHeading([options.teamConfig.context.organization, options.teamConfig.context.notes].filter(Boolean).join("\n\n")), options.runtime) : "",
    agents: agents => renderAgents(agents, options, options.runtime, emitted),
    procedures: skills => projection ? "" : renderAvailableProcedures(skills, skillsDir, options.runtime, options.modeResources, budget !== undefined),
    guides: docs => projection ? renderTrackedStartup(projection,
      raw => demoteAuthoritativeAdditionalInstructionsHeading(adaptContentForRuntime(raw, options.runtime)),
      raw => demoteAuthoritativeAdditionalInstructionsHeading(adaptContentForRuntime(applyTemplateVars(raw, launchVars), options.runtime)))
      : renderProjectAgentGuides(docs, options.resolveFile, options.runtime, options.modeResources, options.templateVars, emitted, options.tracked),
    beforeSkills: () => [renderDeploymentInstructions(options.teamConfig, mode, options.runtime, document, options), ...(projection ? [] : ["## Skills"])],
    skills: skills => projection ? "" : renderSkills(skills, skillsDir, options.runtime, options.modeResources, emitted),
  });
  const additionalInstructions = renderAdditionalInstructions(options.objective, adaptedExtraInstructions, repository, options.repositoryAdmission, options.treehouse, options.ticketWorktreeSelection, options.literalContext);

  const prefix = [
    `# PA Deployment Primer`,
    ``,
    `Runtime: ${options.runtime}`,
    `Team: ${options.teamConfig.name}`,
    `Mode: ${mode?.id ?? "default"}`,
    ``,
    `> **Ticket:** ${options.templateVars?.TICKET_ID || "none"}`,
    ``,
    additionalInstructions,
    renderAdministrativeArtifactRouting(options),
    ...(options.runtime === "pi" && options.workflow ? [
      "## JSON Workflow (pinned)",
      `Run: ${options.workflow.runId}; definition: ${options.workflow.workflowId}/${options.workflow.version}; raw SHA-256: ${options.workflow.sha256}; config: ${options.workflow.configRevision}.`,
      `Next owner: ${options.workflow.nextOwner}. Next action: ${options.workflow.nextAction}.`,
      ...(options.configResourceRoot ? [`Retained instruction/template resources: ${options.configResourceRoot}. Use these pinned files; do not substitute current selected config bytes.`] : []),
      "Use pa_workflow for current status/next and pa_decision for native capture/revocation. This primer is a projection, never approval, completion or effect admission. Do not parse approval paragraphs or fall back to legacy on a v1 failure.",
      "",
    ] : []),
    ...(document ? [
      "## Requirements supporting capabilities",
      ...(options.modeResources ? [`Public identity: ${options.modeResources.binding.identity.publicTeam}/${options.modeResources.binding.identity.publicMode}. Effective native identity and audit actor: requirements/analyze (explicit ${options.modeResources.binding.schemaVersion} mapping). Environment and registry remain ${options.teamConfig.name}/${mode?.id}; this is not impersonation, a retained-session upgrade or human authentication.`] : []),
      ...(mode?.document_profile === MODE_CAPABILITY_PROFILE || mode?.document_profile === READONLY_DOCUMENT_PROFILE ? [
        `Native profile: ${mode.document_profile}. PAPC selects exact capabilities; the native launch binds this selection immutably. This is not a retained v1/v2/v3/v4 session upgrade.`,
        `Selected capability IDs: ${JSON.stringify(parseModeCapabilityPolicy(mode.capability_policy).allow)}. Selected tools: ${JSON.stringify(selectedCapabilityTools(parseModeCapabilityPolicy(mode.capability_policy)))}. An empty set grants no model tools. Omitted tools cannot be invoked by aliases, delegation or reload.`,
        "Use only selected tools with their native schemas and effect owners. Ticket intake preserves original request IDs/content and inspected versions for native CAS recovery. Source discovery is source-only inventory, not installed availability or authority. These semantics do not grant an omitted capability or bypass existing approval, path, secret, workspace or cleanup controls.",
        "Ordinary bash/read/edit/write are available only when explicitly selected. Investigate freely, including the whole normal effective ai-usage workspace; save authored mutable artifacts there. Requirements/analyze must not write repositories or mutate Git, including generated files/caches/build outputs. This is task policy, not a repository sandbox. No builder preparation, resource operations or protected-effect bypass is granted. Existing sessions never widen from config edits. Source support is not installed qualification, public-egress activation or human UAT; follow the separately selected PAPC process.",
      ] : mode?.document_profile === "pa-document-confirmation/v3" || mode?.document_profile === "pa-document-interactions/v4" ? [
        ...(mode?.document_profile === "pa-document-interactions/v4" ? [
          "Native profile: pa-document-interactions/v4. Additive pa_ticket_intake accepts one raw pa-ticket-intake/v1 creation request with stable requestId, kind=intake|companion, exact registered project and title. Search existing work first. The same port supports action=inspect with exact kind/project/ticket, then action=reuse with inspected expectedVersion/expectedTitle/expectedType. Both are read-only: no claim, mutation or primary reassociation. A changed ticket/caller makes reuse stale; reinspect rather than guessing. Intake requires explicit type/priority/estimate/assignee; companion requires a bound primary and defaults feature/medium/M/sinh. Preserve the original ID/content after response loss; changed content conflicts. Returned ID is actual ticket-owner readback, not a primary association or lifecycle change. For limited action=patch-planning, inspect also returns snapshotVersion; send requestId, exact kind/project/ticket, expectedVersion=version, expectedSnapshotVersion=snapshotVersion, and a nonempty patch of title/summary/description/priority/estimate only. Current caller/project and eligible unclaimed planning scope are rechecked inside the ticket mutex; any other current/historical deployment association blocks this narrow port and needs its original owner. Preserve ORIGINAL ID, both versions and patch on recovery; completed replay preserves later work. Arrays/tags/blockers/status/assignee/refs/Git/resource and other-role ports remain unimplemented. pa_capabilities is SOURCE-ONLY target inventory, not actual installed/admitted support. No shell fallback, root/actor/approval overrides or external file-read grant. No selected config/pair adoption is implied by source support.",
        ] : []),
        "Native requirements package and workspace tools have been retired. Existing ticket references and saved decisions remain historical records, not importable grants. No product, Git, resource or builder effects are authorized by this profile.",
      ] : [
        `Retained profile: ${mode?.document_profile ?? "requirements/analyze"}. Native requirements package and workspace tools have been retired. Use admitted ticket and read tools for existing records; this profile grants no shell, source, Git or builder authority.`,
      ]),
      "Retained controlling state and uncertain effects cannot be bypassed through another package. This is capability context, not approval or installed qualification.",
      "",
    ] : []),
    ...(options.rogueOneConfig ? ["## Retained Configuration", `Original selected configuration is projected at ${options.rogueOneConfig.root}. Resolve config-owned relative references inside that projection, relative to their original file. Never substitute live PAPC. This retains instructions, not native permission or current credentials.`, ""] : []),
    content.section ? "\n## Objective" : "## Objective",
    content.objective,
    ``,
    ...(options.builderSession ? [renderBuilderSessionBlocks(options.builderSession, options.runtime), ``] : []),
    `## Runtime Tools`,
    toolReference,
    ``,
    setup ? "## Active Bulletins\nBefore discovery, use pa_bulletin with action=list. Stop on a blocking bulletin; do not invoke a shell." : renderActiveBulletins(options.runtime, document),
    ``,
  ].filter((part) => part !== "").join("\n") + "\n";
  const body = prefix + [
    content.body,
    renderCapturedReferences(options, mode, budget !== undefined),
    ...(options.rogueOne ? [renderGeneralEvidenceRoutes(), "## General Session Audit Notice", rogueOneAuditNotice(options.invocationChannel ?? "cli", options.runtime)] : []),
  ].filter((part) => part !== "").join("\n");
  const blocks = checkTeamBoundary(body, content.section, prefix.length + content.sectionOffset);
  if (content.section) options.onTeamSection?.(content.section);
  // Count PA's own headings only. The first section can quote the operator, whose text never changes.
  // On the shared Markdown path, only outer headings carry authority. Literal
  // examples in comments and indented code must survive without being counted.
  const counted = body.replace(additionalInstructions, () => "## Additional Instructions");
  const authoritative = blocks
    ? lexer(counted).filter(block => block.type === "heading" && block.depth === 2 && /^Additional Instructions$/i.test(block.text)).length
    : countAuthoritativeAdditionalInstructionsHeadings(counted);
  if (authoritative !== 1) {
    throw new Error("Primer generation requires exactly one authoritative Additional Instructions heading.");
  }
  return `${body}\n${renderSizeSignal(body, mode?.id, budget)}`;
}

function renderGeneralEvidenceRoutes(): string {
  return [
    "## Evidence Routes",
    "If a managed check or phase report is unavailable, that route did not run the check or publish the report. This says nothing about a separate file save or product evidence producer.",
    "For ordinary authorized files, use the offered file tools at the admitted destination and verify the saved bytes. No managed check, phase report or additional writer approval is a prerequisite; preserve existing files and stop on a real denial or an unverified save.",
    "For sealed product evidence, use only the product owner's admitted producer, destination and exact output capture. Verify the complete bytes and their binding to the producer and input. If that route fails or is unavailable, name the first blocked operation; do not change writers or destinations to work around it. An ordinary save is not proof of a sealed result.",
  ].join("\n");
}

function renderAdministrativeArtifactRouting(options: GeneratePrimerOptions): string {
  // Both production launchers supply these template variables. They are location
  // inputs to composition, not authenticated caller evidence or writer authority.
  // Never recover them from authored context, PA_DEPLOYMENT_* or a raw root hint.
  // Pinned/retained resources keep their existing routing, not today's defaults.
  const vars = options.templateVars;
  if (vars?.DEPLOY_ID === undefined || options.workflow || options.configResourceRoot) return "";
  const unavailable = () => new Error("Administrative output routing could not be composed.\nCondition: Primer generation stopped before selecting an administrative output location.\nSource: Launcher-supplied deployment naming context.\nReason: The deployment identity, task date, ticket or effective location is invalid; no fallback destination was selected.\nCorrection: Ask the runtime owner to inspect the original launcher context. Impact: none to ask. Actor: agent or operator. New approval: not required to ask; inspection and correction need their own authority. Prerequisite: preserve the original deployment and task context.\nResume Action: Compose again only after the owner supplies valid context. Actual persistence still requires its existing output admission and safety checks.");
  const date = vars.TODAY ?? "", timestamp = Date.parse(date), issue = vars.TICKET_ID || "no-ticket";
  if (!DEPLOYMENT_ID_PATTERN.test(vars.DEPLOY_ID) || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || !Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date
    // Historical adapter labels (for example PAP-TEST) remain safe naming
    // hints. Native ticket admission keeps its own stricter canonical-ID check.
    || (issue !== "no-ticket" && (issue.length > 64 || !/^[A-Z][A-Z0-9]*-[A-Z0-9]+(?:-[A-Z0-9]+)*(?![\s\S])/.test(issue)))) throw unavailable();
  const artifacts = resolve(getDeploymentDir(vars.DEPLOY_ID), "artifacts");
  if (artifacts.length > MAX_DEPLOYMENT_CORRELATION_PATH_CHARS || /[\u0000-\u001f\u007f-\u009f`]/.test(artifacts)) throw unavailable();
  // Minimal projection of PAPC-093's canonical administrative/product/native
  // distinction. Filesystem validation and all finite write grants stay with owners.
  return [
    "## Administrative Artifact Routing",
    `Administrative artifacts: \`${artifacts}\`. New task plans, reports and check evidence belong here.`,
    `Within that directory: \`plans/${date}-${issue}-{slug}/plan.md\`, \`reports/${date}-${issue}-{slug}.md\`, and \`checks/{task}/{new-evidence-file}.json\`. Use descriptive kebab-case components without separators, traversal or control characters; preserve conflicts instead of overwriting or silently renaming.`,
    "Current-deployment routing takes precedence over repository/global output defaults; stale or foreign active plans may be admitted reading evidence but cannot redirect new administrative output.",
    "Requested maintained product files stay in their actual scoped repository destinations; protected native records, logs, decisions and publication stay with their existing owners. Keep source-tool repository/worktree CWD unchanged.",
    "If destination context is missing, inconsistent, denied or uncertain, stop the dependent persistence and report the owning blocker; no repository, temporary, foreign-deployment or alternate-writer fallback, and no disabling safety hooks. Independent safe reading and discussion may continue.",
    "This location guidance is not authentication, output admission or a filesystem write grant. Use existing admitted writers and their path, sensitivity and no-clobber checks; omitted hooks, tools and capabilities remain omitted.",
  ].join("\n");
}

function resolvePrimerRepositoryContext(extraInstructions: string | undefined): PrimerRepositoryContext | undefined {
  if (!extraInstructions || !/^pa_env_vars:$/m.test(extraInstructions)) return undefined;
  const paRepo = extraInstructions.match(/^  PA_REPO:\s*(.*)$/m)?.[1]?.trim();
  if (paRepo === undefined) return undefined;
  const cwd = extraInstructions.match(/^cwd:\s*(.+)$/m)?.[1]?.trim();
  const resolved = paRepo
    ? resolveRepoExecutionPath(paRepo, cwd ?? process.cwd())
    : resolveRepoExecutionPath(undefined, cwd ?? process.cwd());
  return { repoKey: resolved.repoKey, repoRoot: resolved.repoRoot, worktreeRoot: resolved.worktreeRoot };
}

function renderAdditionalInstructions(
  userObjective: string | undefined,
  extraInstructions: string | undefined,
  repository: PrimerRepositoryContext | undefined,
  repositoryAdmission: RepositoryAdmissionEvidence | undefined,
  treehouse: TreehouseLaunchEvidence | undefined,
  ticketWorktreeSelection: TicketWorktreeSelectionEvidence | undefined,
  literalContext: string | undefined,
): string {
  // The operator's own words. Trim blank space around them, change nothing else.
  const objective = userObjective?.trim() || "No user objective override was provided.";
  const extra = extraInstructions ? demoteAuthoritativeAdditionalInstructionsHeading(extraInstructions.trim()) : undefined;
  const contextualInstructions = repository ? applyCanonicalRepositoryEvidence(extra, repository) : extra;
  const repositoryIdentity = renderRepositoryIdentityDomains(repository);
  const repositoryEvidence = renderRepositoryAdmissionEvidence(repositoryAdmission);
  const dirtyBuilderContract = renderDirtyBuilderIntentContract(repositoryAdmission);
  const approvedBorrowerScope = renderApprovedBorrowerScope(repositoryAdmission);
  const treehouseEvidence = renderTreehouseLaunchEvidence(treehouse);
  return ["## Additional Instructions", objective, repositoryIdentity, repositoryEvidence, treehouseEvidence, renderTicketWorktreeSelection(ticketWorktreeSelection), dirtyBuilderContract, approvedBorrowerScope, contextualInstructions, literalContext].filter((part): part is string => Boolean(part)).join("\n\n");
}

function renderRepositoryIdentityDomains(repository: PrimerRepositoryContext | undefined): string | undefined {
  if (!repository?.worktreeRoot || repository.worktreeRoot === repository.repoRoot) return undefined;
  return [
    "### Authoritative Repository Identity Domains",
    `- Canonical identity: registry repo_key=${repository.repoKey} maps to repo_root=${repository.repoRoot}. Compare canonical registry/configuration evidence only with this pair.`,
    `- Runtime identity: PA_REPO, PA_WORKTREE_ROOT, runtime CWD, Git top-level, project/memory root, and registry repo must equal authenticated worktree_root=${repository.worktreeRoot}.`,
    "- Distinct canonical and runtime roots are valid and must not be compared as the same path. Reject crossed-domain, unregistered, or unauthenticated worktree evidence; never substitute an arbitrary checkout.",
  ].join("\n");
}

function renderRepositoryAdmissionEvidence(repositoryAdmission: RepositoryAdmissionEvidence | undefined): string | undefined {
  const snapshot = repositoryAdmission?.gitSnapshot;
  if (repositoryAdmission?.access !== "exclusive-builder" || !snapshot) return undefined;
  return [
    "### Repository Admission Evidence",
    `- Slot: ${repositoryAdmission.slot ?? "implement"}`,
    `- Git: branch=${snapshot.branch}, head=${snapshot.head}, staged=${snapshot.stagedCount}, unstaged=${snapshot.unstagedCount}, untracked=${snapshot.untrackedCount}`,
    "- Recovery: preserve the recorded branch and files; on identity, slot, or snapshot drift, stop before spawn and retry only after the blocking evidence is reconciled.",
  ].join("\n");
}

function renderTicketWorktreeSelection(evidence: TicketWorktreeSelectionEvidence | undefined): string | undefined {
  if (!evidence) return undefined;
  return [
    "### Immutable Ticket Worktree Selection Evidence",
    `- Canonical repository: ${evidence.repoKey} at ${evidence.repoRoot}`,
    `- Ticket: ${evidence.ticket}; selected physical checkout: ${evidence.worktreeRoot}`,
    `- Branch: ${evidence.branch}, state=materialized, base=${evidence.baseSha}, head=${evidence.headSha}`,
    "- Selection only: no builder authority, ticket slot, repository permit, lineage, mutation lease, borrowing or return rights are granted. Preserve existing team/mode permissions.",
    "- No checkout allocation, branch action or ticket write is performed by selection. Never return the selected checkout on this evidence.",
    "- Authentication is reread before launch; this is neither filesystem sandboxing nor an immutable post-spawn snapshot.",
  ].join("\n");
}

function renderTreehouseLaunchEvidence(treehouse: TreehouseLaunchEvidence | undefined): string | undefined {
  if (!treehouse) return undefined;
  return [
    "### Immutable Treehouse Ticket Checkout Evidence",
    `- Authority: ${treehouse.authority}${treehouse.parentDeploymentId ? `, parent=${treehouse.parentDeploymentId}` : ""}`,
    `- Ticket: ${treehouse.ticket}`,
    `- Path: ${treehouse.path}`,
    `- Lease: id=${treehouse.leaseId}, holder=${treehouse.leaseHolder}`,
    `- Branch: ${treehouse.branch}, state=${treehouse.branchState}, base=${treehouse.baseSha ?? "unknown"}, head=${treehouse.headSha}`,
    `- Concurrency: ticket_slot=${treehouse.ticketSlotId}, repository_permit=${treehouse.repositoryPermit}`,
    "- Automatic PA finalization: the matching ticket/worktree slot, repository permit, mutation lease, and borrower evidence finalize on verified terminal handling; the Treehouse lease and branch remain preserved.",
    "### Explicit Treehouse Return Contract",
    "Treehouse return is never automatic. Before one return attempt, prove there is no live PA owner and the checkout is clean with all work committed, then display and re-check the exact repository key/root, ticket, path, branch, full HEAD, lease ID, and lease holder shown above.",
    "Ask Sinh interactively for fresh approval of those exact displayed identities. After approval, first persist a durable ticket comment recording the approval and identities; if that comment fails, do not invoke Treehouse.",
    `Only after the comment succeeds, run exactly one conditional non-force command: \`treehouse return --if-lease-id ${treehouse.leaseId} --if-lease-holder ${treehouse.leaseHolder} ${treehouse.path}\``,
    "Never add --force, merge, rebase, delete the branch, prune, destroy, or claim sandboxing/automatic cleanup. Missing approval, live ownership, dirty/uncommitted state, identity drift, comment failure, or nonzero return preserves the lease and must be reported as the blocker.",
  ].join("\n");
}

function renderDirtyBuilderIntentContract(repositoryAdmission: RepositoryAdmissionEvidence | undefined): string | undefined {
  const snapshot = repositoryAdmission?.gitSnapshot;
  if (repositoryAdmission?.access !== "exclusive-builder" || repositoryAdmission.launchMode !== "foreground" || !snapshot?.dirty) return undefined;
  return [
    "### Mandatory Dirty Repository Intent Contract",
    "The repository was dirty when deployment admission captured the following read-only evidence:",
    `- Branch: ${snapshot.branch}`,
    `- HEAD: ${snapshot.head}`,
    `- Counts: staged=${snapshot.stagedCount}, unstaged=${snapshot.unstagedCount}, untracked=${snapshot.untrackedCount}`,
    `- Bounded porcelain summary (JSON): ${JSON.stringify(snapshot.statusSummary)}`,
    "Before any agent-initiated Git operation or project-file mutation, you MUST:",
    "1. Re-evaluate the current branch, HEAD, and full Git status.",
    "2. Classify whether the observed changes belong to this deployment's ticket or to other work.",
    "3. Propose one concrete action to Sinh: preserve the changes, wait for the other work, or stop this deployment.",
    "4. Ask Sinh for approval before checkout or any other Git or project-file mutation.",
    "5. Immediately before acting on approval, re-read the branch, HEAD, and full Git status; if repository state or the proposed mutation scope drifted, ask Sinh again before acting.",
    "Read-only investigation is allowed while waiting for Sinh, including in builder/orchestrator mode. Approval is not transferable to changed state or broader scope.",
  ].join("\n");
}

function renderApprovedBorrowerScope(repositoryAdmission: RepositoryAdmissionEvidence | undefined): string | undefined {
  const paths = repositoryAdmission?.approvedMutationPaths;
  if (repositoryAdmission?.access !== "exclusive-builder" || repositoryAdmission.launchMode !== "background" || !paths?.length) return undefined;
  return [
    "### Exact Approved Dirty Borrower Scope",
    "Sinh approved preserve-and-continue only for these exact repository-relative current/new paths:",
    ...paths.map((path) => `- ${path}`),
    "No glob or directory-wide authority is implied. Before creating or mutating any other path, or after observing branch, HEAD, status-scope, or unrelated-path drift, stop unchanged and request a fresh parent decision. Borrowing is direct and non-transitive; do not launch a child.",
  ].join("\n");
}

function applyCanonicalRepositoryEvidence(extraInstructions: string | undefined, repository: PrimerRepositoryContext): string {
  const worktreeRoot = repository.worktreeRoot ?? repository.repoRoot;
  const runtimeRepo = worktreeRoot;
  const evidence = `repo_key: ${repository.repoKey}\nrepo_root: ${repository.repoRoot}\nworktree_root: ${worktreeRoot}`;
  if (!extraInstructions) return `<deployment-context>\n${evidence}\n</deployment-context>`;

  const contextMatch = extraInstructions.match(/<deployment-context>\n?([\s\S]*?)\n?<\/deployment-context>/);
  if (!contextMatch) return `${extraInstructions}\n\n<deployment-context>\n${evidence}\n</deployment-context>`;
  const normalizedContext = contextMatch[1]!
    .replace(/^repo_key:.*(?:\n|$)/gm, "")
    .replace(/^repo_root:.*(?:\n|$)/gm, "")
    .replace(/^worktree_root:.*(?:\n|$)/gm, "")
    .replace(/^cwd:.*$/gm, `cwd: ${worktreeRoot}`)
    .replace(/^repo:.*$/gm, `repo: ${worktreeRoot}`)
    .replace(/^  PA_REPO:.*$/gm, `  PA_REPO: ${runtimeRepo}`)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const canonicalContext = `<deployment-context>\n${evidence}${normalizedContext ? `\n${normalizedContext}` : ""}\n</deployment-context>`;
  return extraInstructions.replace(contextMatch[0], canonicalContext);
}

function demoteAuthoritativeAdditionalInstructionsHeading(content: string): string {
  const lines = content.split("\n");
  let fence: { char: "`" | "~"; count: number } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch && !fence) {
      fence = { char: fenceMatch[1]![0] as "`" | "~", count: fenceMatch[1]!.length };
      continue;
    }
    if (fence) {
      const closeMatch = line.match(fence.char === "`" ? BACKTICK_FENCE_CLOSE_RE : TILDE_FENCE_CLOSE_RE);
      if (closeMatch && closeMatch[1]!.length >= fence.count) fence = undefined;
      continue;
    }
    if (/^##\s+Additional Instructions(?:\s+#+)?\s*$/i.test(line.trim())) lines[index] = "### Additional Instructions";
  }
  return lines.join("\n");
}

function countAuthoritativeAdditionalInstructionsHeadings(content: string): number {
  let count = 0;
  let fence: { char: "`" | "~"; count: number } | undefined;
  for (const line of content.split("\n")) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch && !fence) {
      fence = { char: fenceMatch[1]![0] as "`" | "~", count: fenceMatch[1]!.length };
      continue;
    }
    if (fence) {
      const closeMatch = line.match(fence.char === "`" ? BACKTICK_FENCE_CLOSE_RE : TILDE_FENCE_CLOSE_RE);
      if (closeMatch && closeMatch[1]!.length >= fence.count) fence = undefined;
      continue;
    }
    if (/^##\s+Additional Instructions(?:\s+#+)?\s*$/i.test(line.trim())) count += 1;
  }
  return count;
}

/** Tracked Codex uses the same team selection and resources, without managed
 * deployment instructions or claims about another adapter's tools. */
export class CodexGuideError extends TeamCompositionError {}

type TeamInput = Pick<GeneratePrimerOptions, "tracked" | "teamConfig" | "templateVars" | "teamInstruction" | "resolveFile" | "modeResources" | "rogueOneConfig" | "configResourceRoot" | "skillsDir" | "workflow" | "trackedProjection">;

interface TeamRenderer {
  instructionVars?: Record<string, string>;
  objective(text: string): string;
  description(text: string): string;
  context?: string;
  agents(selected: TeamConfig["agents"]): string;
  procedures?(skills: SkillEntry[]): string;
  guides(docs: { file: string; position: number }[], sharedGuidePath?: string): string;
  beforeSkills?(): string[];
  skills(selected: SkillEntry[]): string;
}

function composeTeam(input: TeamInput, mode: DeployMode | undefined, repoKey: string | undefined, adapter: string, render: TeamRenderer) {
  const { teamConfig: team, templateVars = {} } = input;
  const retained = input.modeResources ?? input.rogueOneConfig;
  const root = input.trackedProjection?.root ?? input.configResourceRoot ?? input.rogueOneConfig?.root ?? input.modeResources?.binding.configRoot;
  if (team.instruction && input.workflow && !root) throw new Error("Missing retained team source");
  const captured = input.teamInstruction ?? captureTeamInstruction(team, retained ?? (root ? { root } : undefined));
  if (captured?.path !== team.instruction) throw new Error("Team instruction selection changed");
  const home = captured && (root ?? getPlatformHomeDir());
  const identity = captured && home && resolve(home, captured.path);
  function duplicate(file: string) {
    if (!identity || !home) return false;
    const path = resolve(home, file);
    if (identity === path) return true;
    if (!retained && !input.trackedProjection && existsSync(path) && realpathSync(path) === identity) throw new TeamCompositionError("alias");
    return false;
  }
  const agents = selectAgents(team, mode).map(agent =>
    agent.instruction && duplicate(agent.instruction) ? { ...agent, instruction: undefined } : agent);
  if (input.tracked && mode?.agents?.some(name => !agents.some(agent => agent.name === name))) throw new TeamCompositionError("role");
  const selectedGuides = collectGlobalDocs(team, mode, repoKey);
  const guides = selectedGuides
    .map((file, index) => ({ file, position: index + 1 }))
    .filter(guide => {
      if (!duplicate(guide.file)) return true;
      if (input.tracked && captured && isPlaceholderTemplate(captured.body)) throw new TeamCompositionError(guide.position, true);
      return false;
    });
  // A guide rendered as the team instruction still supplies a base for relative links.
  const sharedGuidePath = guides.length < selectedGuides.length ? identity : undefined;
  const skills = collectSkills(team, mode);
  if (identity) {
    const source = mode?.objective ?? team.objective;
    if ((source.endsWith(".md") && duplicate(source))
      || skills.some(skill => skill["inject-as"] !== "reference" && duplicate(resolve(input.skillsDir ?? (root ? resolve(root, "skills/global") : getSkillsDir()), skill.name, "SKILL.md")))
      || (input.rogueOneConfig && agents.some(agent => agent.skill && duplicate(agentSkillResource(agent.skill)))))
      throw new TeamCompositionError("conflict");
  }
  const objective = render.objective(resolveConfiguredObjective(input, mode));
  const section = captured ? teamSection(captured.body, render.instructionVars ?? templateVars, adapter, PA_CLI_SUBCOMMANDS) : "";
  const nest = (text: string) => section && text ? nestTeamHeadings(text, 2) : text;
  const description = team.description?.trim() ? render.description(nest(team.description)) : "";
  let roles: string;
  try { roles = render.agents(agents); }
  catch (error) {
    if (!section || retained || input.trackedProjection) throw error;
    throw new TeamCompositionError("role");
  }
  const separator = adapter === "pa" || section ? "\n\n" : "\n";
  const header = adapter !== "pa" || description || section
    ? ["## Team", description, nest(render.context ?? "")].filter(Boolean).join(separator) : "";
  const body = [
    header, section,
    ...(adapter !== "pa" || section ? ["## Agents"] : []),
    roles, render.procedures?.(skills) ?? "", render.guides(guides, sharedGuidePath),
    ...(render.beforeSkills?.() ?? []), render.skills(skills),
  ].filter(Boolean).join(separator);
  return { objective, body, section, sectionOffset: header.length + separator.length };
}

export function codexTeamInstructions(teamConfig: TeamConfig, mode: DeployMode | undefined, templateVars: Record<string, string>, cwd = process.cwd(), teamInstruction?: TeamInstruction): string {
  return appendCodexTeam("", teamConfig, mode, templateVars, cwd, teamInstruction);
}

/** Check Markdown in the actual session wrapper, including its user objective. */
export function appendCodexTeam(prefix: string, teamConfig: TeamConfig, mode: DeployMode | undefined, templateVars: Record<string, string>, cwd: string, teamInstruction?: TeamInstruction, trackedProjection?: TrackedPrimerProjection): string {
  return appendTrackedTeam("codex", prefix, teamConfig, mode, templateVars, cwd, teamInstruction, trackedProjection);
}

export function appendTrackedTeam(runtime: "codex" | "agy", prefix: string, teamConfig: TeamConfig, mode: DeployMode | undefined, templateVars: Record<string, string>, cwd: string, teamInstruction?: TeamInstruction, trackedProjection?: TrackedPrimerProjection): string {
  const emitted = new Set<string>();
  const adapt = (text: string) => text.replaceAll("<runtime-adapter>", "pa");
  function include(file: string, label: string, position?: number) {
    const path = resolve(trackedProjection?.root ?? getPlatformHomeDir(), file);
    if (emitted.has(path)) return "";
    let body: string;
    try { body = trackedProjection ? trackedProjection.role(file) : readFileSync(path, "utf8"); }
    catch (error) {
      if (trackedProjection) throw error;
      throw position ? new CodexGuideError(position) : new TeamCompositionError("role");
    }
    if (!body.trim() || isPlaceholderTemplate(body)) throw position ? new CodexGuideError(position, true) : new TeamCompositionError("role");
    emitted.add(path);
    return `${label} (${path})\n\n${adapt(applyTemplateVars(body, { ...templateVars, RUNTIME_ADAPTER: "pa" }))}`;
  }
  const repoKey = mode?.project_guides && Object.keys(mode.project_guides).length
    ? resolveRepoExecutionPath(undefined, cwd, { allowLinkedWorktreeCwd: true }).repoKey : undefined;
  const content = composeTeam({ tracked: true, teamConfig, templateVars, teamInstruction, trackedProjection }, mode, repoKey, "pa", {
    objective(text) {
      if (!text.trim() || (mode?.objective?.endsWith(".md") && text === mode.objective)) throw new Error("Missing objective");
      return adapt(text);
    },
    description: adapt,
    agents(agents) {
      return agents.flatMap(agent => [`### Agent: ${agent.name}`, adapt(agent.role), agent.instruction ? include(agent.instruction, "Role instructions") : ""]).filter(Boolean).join("\n\n");
    },
    guides(guides, sharedGuidePath) {
      if (trackedProjection) return renderTrackedStartup(trackedProjection, adapt,
        raw => adapt(applyTemplateVars(raw, { ...templateVars, RUNTIME_ADAPTER: "pa" })));
      if (!guides.length && !sharedGuidePath) return "";
      const lines = ["## Workflow guides",
        runtime === "agy"
          ? "Resolve relative links from each source file. Use only available native agy tools. PA task tracking and managed workflows are unavailable."
          : "Resolve relative links from each source file. Apply guidance for tracked Codex only. Use cxpa task for task tracking. Pi and Claude tools are unavailable here. Follow the launch facts below and report missing capabilities."];
      if (sharedGuidePath) lines.push(`Workflow guide (${sharedGuidePath}) is included above as the Team instruction.`);
      for (const { file, position } of guides) {
        lines.push(include(file, "Workflow guide", position));
      }
      return lines.filter(Boolean).join("\n\n");
    },
    skills(skills) {
      if (trackedProjection) return "";
      const lines = [];
      for (const skill of skills) {
        const path = resolve(getSkillsDir(), skill.name, "SKILL.md");
        if (!existsSync(path)) continue;
        lines.push(`Skill ${skill.name}: ${path}`);
        if (skill["inject-as"] !== "reference") lines.push(adapt(readFileSync(path, "utf8")));
      }
      return lines.join("\n\n");
    },
  });
  const introduction = prefix + content.objective + (content.body ? "\n\n" : "");
  const body = introduction + content.body;
  checkTeamBoundary(body, content.section, introduction.length + content.sectionOffset);
  return body;
}

function resolveConfiguredObjective(options: Pick<GeneratePrimerOptions, "teamConfig" | "templateVars" | "resolveFile" | "modeResources" | "rogueOneConfig" | "trackedProjection">, mode: DeployMode | undefined): string {
  const rawObjective = mode?.objective ?? options.teamConfig.objective;
  if (options.trackedProjection) return applyTemplateVars(!rawObjective.includes("\n") && rawObjective.endsWith(".md") ? options.trackedProjection.role(rawObjective) : rawObjective, options.templateVars ?? {});
  if (options.rogueOneConfig) return applyTemplateVars(!rawObjective.includes("\n") && rawObjective.endsWith(".md") ? options.rogueOneConfig.read(rawObjective) : rawObjective, options.templateVars ?? {});
  if (options.modeResources) return applyTemplateVars(options.modeResources.read(rawObjective), options.templateVars ?? {});
  if (!mode?.objective) return applyTemplateVars(rawObjective, options.templateVars ?? {});

  const resolved = options.resolveFile?.(mode.objective) ?? resolve(getPlatformHomeDir(), mode.objective);
  if (!existsSync(resolved)) return applyTemplateVars(rawObjective, options.templateVars ?? {});
  return applyTemplateVars(readFileSync(resolved, "utf-8"), options.templateVars ?? {});
}

function applyTemplateVars(content: string, vars: Record<string, string>): string {
  let result = content;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replaceAll(`{{${key}}}`, value);
  }
  return result;
}

function selectMode(teamConfig: TeamConfig, requestedMode?: string): DeployMode | undefined {
  const id = requestedMode ?? teamConfig.default_mode;
  return id ? teamConfig.deploy_modes?.find((mode) => mode.id === id) : undefined;
}

function selectAgents(teamConfig: TeamConfig, mode: DeployMode | undefined): TeamConfig["agents"] {
  if (!mode?.agents) return teamConfig.agents;
  const selected = new Set(mode.agents);
  return teamConfig.agents.filter((agent) => selected.has(agent.name));
}

function collectSkills(teamConfig: TeamConfig, mode: DeployMode | undefined): SkillEntry[] {
  const skills: SkillEntry[] = [];
  // pa-platform does not currently package a terse-mode skill. Do not render a
  // missing operational skill; re-enable only when a canonical source exists.
  skills.push(...(mode?.skills ?? []));
  return skills;
}

function collectGlobalDocs(teamConfig: TeamConfig, mode: DeployMode | undefined, repoKey: string | undefined): string[] {
  return [
    ...(teamConfig.global_docs ?? []),
    ...(mode?.global_docs ?? []),
    ...(repoKey ? mode?.project_guides?.[repoKey] ?? [] : []),
  ];
}

function renderAgents(agents: TeamConfig["agents"], options: GeneratePrimerOptions, runtime: RuntimeName, emitted?: Set<string>): string {
  return agents.map((agent) => {
    const lines = [`### Agent: ${agent.name}`, `Role: ${agent.role}`];
    if (agent.model) lines.push(`Model: ${agent.model}`);
    if (agent.instruction && !emitted?.has(agent.instruction)) {
      emitted?.add(agent.instruction);
      const content = resolveInstruction(options, agent.instruction);
      lines.push("", `<instruction-file name="${agent.name}">`, demoteHeadings(adaptContentForRuntime(content, runtime)), `</instruction-file>`);
    }
    const agentSkill = agent.skill ? agentSkillResource(agent.skill) : undefined;
    if (options.rogueOneConfig && agentSkill && !emitted?.has(agentSkill)) {
      emitted?.add(agentSkill);
      lines.push("", `<agent-skill name="${agent.name}">`, demoteHeadings(adaptContentForRuntime(options.rogueOneConfig.read(agentSkill), runtime)), "</agent-skill>");
    }
    return lines.join("\n");
  }).join("\n\n");
}

function resolveInstruction(options: GeneratePrimerOptions, instruction: string): string {
  if (options.trackedProjection) return applyTemplateVars(options.trackedProjection.role(instruction), options.templateVars ?? {});
  if (options.rogueOneConfig) return applyTemplateVars(options.rogueOneConfig.read(instruction), options.templateVars ?? {});
  if (options.modeResources) return applyTemplateVars(options.modeResources.read(instruction), options.templateVars ?? {});
  const resolved = options.resolveFile?.(instruction) ?? resolve(getPlatformHomeDir(), instruction);
  if (!options.tracked && !existsSync(resolved) && !options.teamConfig.instruction) return `(missing instruction: ${instruction})`;
  const body = applyTemplateVars(readFileSync(resolved, "utf-8"), options.templateVars ?? {});
  if (options.tracked && (!body.trim() || isPlaceholderTemplate(body))) throw new TeamCompositionError("role");
  return body;
}

function renderSkills(skills: SkillEntry[], skillsDir: string, runtime: RuntimeName, resources?: ModeResourceSnapshot, emitted?: Set<string>): string {
  const inlined = skills.filter((skill) => {
    const path = `skills/global/${skill.name}/SKILL.md`;
    if (skill["inject-as"] === "reference" || emitted?.has(path)) return false;
    emitted?.add(path); return true;
  });
  if (inlined.length === 0) return "(none)";
  return inlined.map((skill) => {
    const resource = `skills/global/${skill.name}/SKILL.md`, path = resources ? resolve(resources.binding.configRoot, resource) : resolve(skillsDir, skill.name, "SKILL.md");
    const body = demoteHeadings(adaptContentForRuntime(resources ? resources.read(resource) : existsSync(path) ? readFileSync(path, "utf-8") : `(missing skill: ${path})`, runtime));
    return `<${skill["inject-as"]} name="${skill.name}" path="${path}">\n${body}\n</${skill["inject-as"]}>`;
  }).join("\n\n");
}

function renderCapturedReferences(options: GeneratePrimerOptions, mode: DeployMode | undefined, lean = false): string {
  const resources = options.modeResources;
  if (!resources) return "";
  const active = new Set([resources.binding.resourcePath, options.teamConfig.instruction, ...(lean ? [SELECTED_PRIMER_BUDGET_PATH] : []), mode?.objective,
    ...selectAgents(options.teamConfig, mode).map(agent => agent.instruction),
    ...collectGlobalDocs(options.teamConfig, mode, resources.binding.repoKey),
    ...collectSkills(options.teamConfig, mode).filter(skill => skill["inject-as"] !== "reference").map(skill => `skills/global/${skill.name}/SKILL.md`)]);
  const references = resources.binding.resources.filter(resource => !active.has(resource.path));
  if (lean) return [
    "## Selected reference-only resources",
    "Active obligations are included above. These optional references are not active instructions or new capabilities. Read only task-relevant bodies with the selected read tool using the exact selected-resource: locator (and offset/limit for continuation). Reading does not activate obligations, select tools or extend the immutable inventory. Never substitute mutable checkout paths; unavailable or denied reads block only the dependent task.",
    `Config revision: ${resources.binding.configRevision}. Reference resources: ${references.length}.`,
    ...references.map(resource => `- ${resource.path} (reference-only). Read: ${SELECTED_RESOURCE_PREFIX}${resource.path}; SHA-256: ${resource.sha256}`),
  ].join("\n");
  return references.map(resource =>
    `### Captured reference-only resource: ${resource.path}\nSHA-256: ${resource.sha256}\n${demoteHeadings(adaptContentForRuntime(resources.read(resource.path), options.runtime))}`
  ).join("\n\n");
}

function renderActiveBulletins(runtime: RuntimeName, document = false): string {
  if (runtime === "pi" && document) return [
    "## Active Bulletins",
    "Use pa_bulletin with action=list before discovery. Respect actual blocking bulletins for this team or all teams; do not bypass a safety boundary.",
  ].join("\n");
  return [
    "## Active Bulletins",
    `Before starting work, run \`${RUNTIME_ADAPTER[runtime]} bulletin list\`.`,
    "If any active bulletin blocks this team or all teams, stop immediately and report the blocking bulletin. Do not continue until it is resolved.",
    "If there are no blocking bulletins, proceed with the startup priority and ticket-alignment checks.",
  ].join("\n");
}

const PROCEDURE_CATALOG: ReadonlyArray<readonly [string, string]> = [
  ["pa-startup", "startup order, bulletin checks, ticket/objective alignment, and additional-instructions priority"],
  ["pa-ticket-workflow", "ticket claim/update/handoff, doc-ref handling, and one-ticket-per-work-item rules"],
  ["pa-session-log", "session logs, artifact finalization, shutdown, and registry completion"],
  ["pa-self-improvement", "required self-reflection content for session logs"],
  ["pa-registry", "deployment completion markers and post-completion updates"],
  ["pa-communication", "cross-team and Sinh communication conventions"],
  ["pa-bulletin", "blocking bulletin protocol and resolution workflow"],
];

function renderAvailableProcedures(skills: SkillEntry[], skillsDir: string, runtime: RuntimeName, resources?: ModeResourceSnapshot, lean = false): string {
  assertSupportedRuntime(runtime);
  const intro = "Use the injected pa-platform skills below as the canonical operational procedures for this run. They are rendered from packaged `skills/` content, not external skill folders.";
  const lines = ["## Available Procedures", intro];
  const inlined = skills.filter((skill) => skill["inject-as"] !== "reference");
  const referenceSkills = skills.filter((skill) => skill["inject-as"] === "reference");
  if (inlined.length > 0) {
    for (const skill of inlined) {
      const description = PROCEDURE_CATALOG.find(([name]) => name === skill.name)?.[1];
      lines.push(description ? `- ${skill.name}: ${description}.` : `- ${skill.name}: injected below.`);
    }
  }
  if (referenceSkills.length > 0) {
    if (inlined.length > 0) lines.push("");
    const paCliHint = referenceSkills.some((skill) => skill.name === "pa-cli")
      ? " Start by reading pa-cli for CLI reference."
      : "";
    lines.push(resources ? (lean ? "Reference-only methods are listed below with their selected transitive resources; load task-relevant bodies through the selected read tool, not the native skill loader. Reading does not activate instructions or capabilities:" : "Reference-only methods are captured below with their transitive resources; they are not active instructions or new capabilities:") : `Reference skills (use the Read tool to load any skill below when you need it)${paCliHint}:`);
    for (const skill of referenceSkills) {
      const path = lean ? `${SELECTED_RESOURCE_PREFIX}skills/global/${skill.name}/SKILL.md` : resolve(resources?.binding.configRoot ?? skillsDir, ...(resources ? ["skills/global"] : []), skill.name, "SKILL.md");
      const description = PROCEDURE_CATALOG.find(([name]) => name === skill.name)?.[1];
      lines.push(description ? `- ${skill.name}: ${description}. Path: \`${path}\`` : `- ${skill.name}: Path: \`${path}\``);
    }
  }
  if (inlined.length === 0 && referenceSkills.length === 0) {
    lines.push("- No PA operational skills are injected for this mode. Follow the objective and runtime tool guidance.");
  }
  return lines.join("\n");
}

function renderProjectAgentGuides(globalDocs: { file: string; position: number }[], resolveFile: ((relativePath: string) => string | undefined) | undefined, runtime: RuntimeName, resources?: ModeResourceSnapshot, vars?: Record<string, string>, emitted?: Set<string>, tracked = false): string {
  assertSupportedRuntime(runtime);
  if (globalDocs.length === 0) return "";
  const lines = ["## Project Agent Guides"];
  for (const { file: doc, position } of globalDocs) {
    if (emitted?.has(doc)) continue;
    emitted?.add(doc);
    const resolved = resources ? undefined : resolveFile?.(doc) ?? resolve(getPlatformHomeDir(), doc);
    if (!resources && (!resolved || !existsSync(resolved))) {
      if (tracked) throw new TeamCompositionError(position);
      lines.push(`- ${doc} (missing: ${resolved})`);
      continue;
    }
    const raw = resources ? applyTemplateVars(resources.read(doc), { ...vars, RUNTIME_ADAPTER: RUNTIME_ADAPTER[runtime] }) : readFileSync(resolved!, "utf-8");
    if (tracked && (!raw.trim() || isPlaceholderTemplate(raw))) throw new TeamCompositionError(position, true);
    if (!emitted && isPlaceholderTemplate(raw)) {
      lines.push(`- ${doc} (skipped: placeholder-only template)`);
      continue;
    }
    const body = demoteAuthoritativeAdditionalInstructionsHeading(adaptContentForRuntime(raw, runtime));
    lines.push(body);
  }
  return lines.join("\n");
}

const PLACEHOLDER_TOKEN_RE = /<[A-Za-z][A-Za-z0-9 _./-]*>/g;
// MIN-B: also match headings with an EMBEDDED placeholder token (e.g.
// `### C1: <Convention Title>`), not just headings that start with one. This
// narrows the future risk window where a template heading slips past detection
// because the placeholder is not the first token. Headings only — generic
// `<T>` inside prose/code is handled separately by PLACEHOLDER_TOKEN_RE.
// MIN-C3-3 (accepted limitation): PLACEHOLDER_TOKEN_RE also matches legit
// generic/HTML angle tokens (`Array<string>`, `<div>`), so a heading-less prose
// doc with >=3 such tokens is skipped as a placeholder. Narrowing to exclude
// code-fence content would break the existing test where all placeholder tokens
// are inside a ``` fence. The `pa: keep-content` opt-out is the documented escape
// hatch for docs that are falsely classified as placeholder templates.
const PLACEHOLDER_HEADING_RE = /^#{1,6}\s+.*<[A-Za-z][A-Za-z0-9 _./-]*>/m;
// Self-ID requires an explicit `# Template:` front-matter marker (colon required).
// A bare `# Template Engine Conventions` prose title (space, no colon) must NOT
// self-identify as a placeholder, so a legit doc with such a title and ≥3 generics
// is still injected (MAJ-1 fix). The `> **Template:**` blockquote form is retained.
const TEMPLATE_SELF_ID_RE = /(?:^#\s*Template:|^>\s+\*\*Template:\*\*)/m;
const PLACEHOLDER_OPT_OUT_RE = /<!--\s*pa:\s*skip-placeholder-template\s*-->/;
const PLACEHOLDER_FORCE_INCLUDE_RE = /<!--\s*pa:\s*keep-content\s*-->/;

function isPlaceholderTemplate(body: string): boolean {
  if (PLACEHOLDER_FORCE_INCLUDE_RE.test(body)) return false;
  if (PLACEHOLDER_OPT_OUT_RE.test(body)) return true;
  const tokens = body.match(PLACEHOLDER_TOKEN_RE);
  if (!tokens || tokens.length < 3) return false;
  if (TEMPLATE_SELF_ID_RE.test(body)) return true;
  const headingLines = body.split("\n").filter((line) => /^#{1,6}\s+/.test(line));
  if (headingLines.length === 0) return true;
  const filledHeadings = headingLines.filter((line) => !PLACEHOLDER_HEADING_RE.test(line));
  return filledHeadings.length === 0;
}

const REPO_SETUP_TOOL_REFERENCE = [
  "Use the registered pa_repo_setup tool with one strict JSON request string:",
  '- {"action":"discover","path":"."} lists a bounded directory; descend with repository-relative paths.',
  '- {"action":"read","path":"package.json"} reads a bounded UTF-8 file; search adds action=search and a literal query.',
  '- {"action":"observe","paths":["package.json"]} returns native SHA256 input observations. Never invent hashes.',
  '- {"action":"inspect"} reads the candidate reference and native Node executable/version/ABI observation. A null executable or incompatible project requirement is a blocker, not permission to guess or probe a command.',
  '- {"action":"stage","expected":null,"candidate":"<raw catalogue JSON>"} stages only the fixed candidate; updating requires the exact previous reference. Prerequisite hashes are rechecked.',
  "These discovery operations are registered by the runtime itself; generic read/search tool availability is not assumed. Linux descriptor confinement, owned non-symlink files, sensitive filtering and finite input/output limits apply.",
].join("\n");

function renderSelectedRequirementsCompletion(options: GeneratePrimerOptions): string {
  const source = "primers/fragments/shared/completion.md";
  // An explicit retained resolver must NEVER fall back to today's config.
  const path = options.resolveFile ? options.resolveFile(source) : resolve(getPlatformHomeDir(), source);
  const unavailable = () => new Error("Requirements instructions could not be composed.\nCondition: The selected completion fragment is unavailable.\nSource: Selected requirements resource composition.\nReason: Its exact body cannot be loaded; current config must not replace retained resources.\nCorrection: Ask the config/runtime owner to reconcile the selected resource closure. Impact: none to ask. Actor: agent or operator. New approval: not required to ask; changes need their own authority. Prerequisite: preserve the selected configuration and session identity.\nResume Action: Generate the primer only after the selected resource is available; do not upgrade retained sessions or infer new capabilities.");
  if (!path || !existsSync(path)) throw unavailable();
  let bytes: Buffer;
  try { bytes = readFileSync(path); } catch { throw unavailable(); }
  if (!bytes.length || bytes.length > 65_536) throw unavailable();
  let body: string;
  try { body = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw unavailable(); }
  body = applyTemplateVars(body, { ...options.templateVars, RUNTIME_ADAPTER: "ppa" });
  return `<!--pa:selected-completion path=${source} sha256=${digest(bytes)}-->\n${demoteAuthoritativeAdditionalInstructionsHeading(adaptContentForRuntime(body, "pi"))}`;
}

function renderDeploymentInstructions(teamConfig: TeamConfig, mode: DeployMode | undefined, runtime: RuntimeName, document = false, options?: GeneratePrimerOptions): string {
  assertSupportedRuntime(runtime);
  const selectedPolicy = runtime === "pi" && document && (mode?.document_profile === MODE_CAPABILITY_PROFILE || mode?.document_profile === READONLY_DOCUMENT_PROFILE);
  if (runtime === "pi" && document) return [
    "## Deployment Instructions",
    selectedPolicy
      ? "PAPC owns the requirements process. Use only explicitly selected tools; ordinary bash/read/edit/write may be used only when selected. Repository/Git writing, builder preparation and resource operations are not granted. Do not use shell or generic writers for logging/registry bookkeeping."
      : "PAPC owns the requirements process. Use only native tools exposed in this document session; no shell, generic source/Git writers, builder preparation or resource operations are granted.",
    "Record meaningful feedback and exact returned package/effect locators with pa_ticket comments and admitted ordinary artifact links. Administrative status is not approval; protected publication/queue must use their native owners.",
    "Session/registry terminal publication belongs to the runtime. Exit with Pi's existing /quit, Ctrl-C, EOF or terminal-close controls when finished; do not issue manual registry commands or write logs outside the authorized artifact roots.",
    "Failed checks or missing optional helpers constrain their dependent operations only. Preserve actual failures, diagnose/repair authorized drafts and report specific limitations; independent safe reads, discussion and drafting remain available. Protected denials and conflicting/uncertain effects remain enforced.",
    ...(selectedPolicy && options && !options.modeResources ? [renderSelectedRequirementsCompletion(options)] : []),
  ].join("\n");
  if (runtime === "pi" && teamConfig.name === "repo-setup" && mode?.id === "setup") return [
    "## Deployment Instructions",
    "Ticketless, primary-root, candidate-only setup: discover, read/search, observe prerequisites, inspect, then stage using pa_repo_setup.",
    "No Bash, generic writers, source/Git edits, child deployments, credentials, approval, execution, ticket mutation or manual lifecycle/registry commands. Never infer execution readiness from staging.",
    "Report the exact candidate reference and blockers to the operator. Credential entry and catalogue approval belong to an independent real operator terminal; never request or handle its password.",
    "On failure, stop and preserve evidence. Session/registry terminal handling belongs to the runtime; exit with the existing Pi controls when finished. Do not write session logs or complete/update registry state yourself.",
  ].join("\n");
  if (isPlainInteractiveMode(mode)) return [
    "## Deployment Instructions",
    runtime === "claudecode"
      ? "Use only tools exposed in the current Claude Code session. Follow the selected team instructions for task policy. When the work is finished, run `cpa registry complete $PA_DEPLOYMENT_ID --status <success|partial|failed> --summary \"<one line>\"` in the shell; it stages the completion, which is published when this session exits."
      : "Use only tools exposed in the current Pi session. Follow the selected team instructions for task policy.",
    ...(runtime === "pi" && teamConfig.name === "analyst" && mode?.id === "analyze" ? [
      "Analyst execution is instruction-only: runtime confinement and repository-write prevention are not established. This is not a read-only sandbox; instructions can fail. PAP-338 retains future technical read-only support.",
      "Do not edit product, repository, configuration or test files; do not implement, commit or perform source/Git writes, switch roles to implement, or launch implementation. Refuse requests to edit and commit, including self-improvement requests. Read and analyze instead, following the selected ordered Analyst workflow and asking the operator when input is required.",
      "Use offered ordinary file tools only for authorized current-producer analysis/report artifacts outside repositories. Preserve deliberate tool omissions and privacy/sensitive-command denials; do not enable tools or substitute a writer. Native ticket, decision, log and publication records stay with their existing authenticated owners. Report actual blockers and next owner/action; tool availability grants no repository-write authority.",
    ] : []),
  ].join("\n");
  const implementReportOnly = teamConfig.name === "builder" && mode?.id === "implement";
  const lifecycleInstruction = implementReportOnly
    ? "For builder/implement ticket work, status updates are prohibited. Report completion through the ticket comment and persistent artifact output; status transitions belong to the parent flow or orchestrator."
    : "For ticket work, keep lifecycle updates on the ticket: claim when starting, comment on meaningful progress, attach persistent doc_refs before handoff, and advance status only after required artifacts exist.";
  return [
    "## Deployment Instructions",
    "Use `ppa` for PA platform workflow commands. Use `ppa serve` for Agent API server lifecycle. Use only tools exposed in the current Pi session.",
    lifecycleInstruction,
    "Save session logs under `sessions/YYYY/MM/agent-team/` and finalize registry state with `ppa registry complete` or `ppa registry update` when the run finishes.",
    "In a foreground Pi deployment, `ppa registry complete` safely stages the completion payload while the registry remains `running`; publication is deferred until the Pi session exits. Continue working or exit with Pi's existing `/quit`, Ctrl-C, EOF, or terminal-close controls — no additional PA shutdown command is required. Background Pi completion remains immediate.",
    "On verification failure or abort, stop, keep the ticket in its current work state, add failure tags/comments, and report the exact command or condition that failed.",
  ].join("\n");
}

const PA_CLI_SUBCOMMANDS = [
  "board",
  "bulletin",
  "daily",
  "deploy",
  "evaluate",
  "health",
  "idea",
  "registry",
  "remove-timer",
  "report",
  "repos",
  "requirements",
  "schedule",
  "serve",
  "status",
  "teams",
  "ticket",
  "timers",
  "trash",
].join("|");

const PA_CLI_COMMAND_RE = new RegExp(`(^|[\\s\`'"(=:{])pa(?=\\s+(?:${PA_CLI_SUBCOMMANDS})\\b)`, "gm");
// Legacy wrapper environment prefixes confer no adapter authority. Strip the
// generic shell form, rather than retaining a removed runtime's environment API.
const LEGACY_ENV_COMMAND_PREFIX_RE = new RegExp(`(^|[\\s\`'"(=:{])(?:unset\\s+[A-Z_][A-Z0-9_]*|[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\\S+))\\s*(?:&&\\s*)?(?=pa\\s+(?:${PA_CLI_SUBCOMMANDS})\\b)`, "gm");
const LEGACY_ENV_PROSE_LINE_RE = /^\s*(?:unset\s+[A-Z_][A-Z0-9_]*|[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S+))\s*(?:&&\s*)?(?:[a-z][a-z0-9-]*)\s+(?:deploy|status|registry|ticket|board|bulletin)\b.*(?:\n|$)/gm;
const EXTERNAL_AGENT_SKILLS_PATH_RE = /(?:~|\/home\/[^\s"`<>]+)\/\.[a-z][\w-]*\/skills/g;
const RUNTIME_ADAPTER: Readonly<Record<RuntimeName, string>> = {
  pi: "ppa",
  claudecode: "cpa",
};

function adaptContentForRuntime(content: string, runtime: RuntimeName): string {
  const adapted = content.replaceAll("<runtime-adapter>", RUNTIME_ADAPTER[runtime]);
  if (runtime === "pi") {
    return adapted
      .replace(LEGACY_ENV_COMMAND_PREFIX_RE, "$1")
      .replace(PA_CLI_COMMAND_RE, "$1ppa")
      .replace(LEGACY_ENV_PROSE_LINE_RE, "")
      .replace(/`pa` CLI/g, "`ppa` CLI")
      .replace(/\bPA CLI\b/g, "PPA CLI")
      .replace(/\bpa CLI\b/g, "ppa CLI")
      .replace(/\bpa commands\b/g, "ppa commands")
      .replace(/\bpa command\b/g, "ppa command")
      .replace(EXTERNAL_AGENT_SKILLS_PATH_RE, "packaged pa-platform skills")
      .replace(/\bAskUserQuestion\b/g, "a direct user question")
      .replace(/\bTeamCreate\b/g, "team coordination capability")
      .replace(/\bSendMessage\b/g, "durable ticket-comment handoff")
      .replace(/\bScheduleWakeup\b/g, "scheduled deployment capability");
  }
  if (runtime === "claudecode") {
    // Claude Code keeps its native tool names (AskUserQuestion, TodoWrite); only
    // the PA launcher wording and Pi-specific tool names are adapted.
    return adapted
      .replace(LEGACY_ENV_COMMAND_PREFIX_RE, "$1")
      .replace(PA_CLI_COMMAND_RE, "$1cpa")
      .replace(LEGACY_ENV_PROSE_LINE_RE, "")
      .replace(/`pa` CLI/g, "`cpa` CLI")
      .replace(/\bPA CLI\b/g, "CPA CLI")
      .replace(/\bpa CLI\b/g, "cpa CLI")
      .replace(/\bpa commands\b/g, "cpa commands")
      .replace(/\bpa command\b/g, "cpa command")
      .replace(EXTERNAL_AGENT_SKILLS_PATH_RE, "packaged pa-platform skills")
      .replace(/`todo`/g, "`TodoWrite`");
  }
  return adapted;
}

const ATX_HEADING_LINE_RE = /^(#{1,6})(?=\s)(.*)$/;
// Hoisted fence-close regexes (MIN-5): avoid compiling a new RegExp per in-fence line.
// Capture group provides the close-run string so we can verify its length >= opening count (MIN-C3-2).
const BACKTICK_FENCE_CLOSE_RE = /^\s*(`{3,})\s*$/;
const TILDE_FENCE_CLOSE_RE = /^\s*(~{3,})\s*$/;
// Known primer top-level section headers (h2). An injected heading whose demoted
// form exactly matches one of these is demoted one extra level to avoid collision (MIN-1).
const PRIMER_SECTION_HEADERS: ReadonlySet<string> = new Set([
  "## Additional Instructions",
  "## Administrative Artifact Routing",
  "## User Objective",
  "## Objective",
  "## Approved plan",
  "## Manager working rules",
  "## Runtime Tools",
  "## Active Bulletins",
  "## Team",
  "## Agents",
  "## Available Procedures",
  "## Project Agent Guides",
  "## Deployment Instructions",
  "## Skills",
  "## Extra Instructions",
  "## Memory Docs",
]);

function demoteHeadings(content: string): string {
  const lines = content.split("\n");
  let inFence: { char: string; count: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const openMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (openMatch && !inFence) {
      inFence = { char: openMatch[1]!.charAt(0), count: openMatch[1]!.length };
      continue;
    }
    if (inFence) {
      const closeMatch = line.match(inFence.char === "`" ? BACKTICK_FENCE_CLOSE_RE : TILDE_FENCE_CLOSE_RE);
      if (closeMatch && closeMatch[1]!.length >= inFence.count) inFence = null;
      continue;
    }
    const m = line.match(ATX_HEADING_LINE_RE);
    if (!m) continue;
    const level = m[1]!.length;
    if (level >= 6) continue;
    const demotedLevel = level + 1;
    const demotedText = `${"#".repeat(demotedLevel)}${m[2]}`;
    // Collision guard (MIN-1): if the demoted form matches a known primer section header,
    // demote one extra level (h1→h3 instead of h1→h2) so AC4 holds for h1 titles whose
    // text coincides with a primer section name. Cap at h6.
    if (demotedLevel < 6 && PRIMER_SECTION_HEADERS.has(demotedText.trim())) {
      const extraLevel = Math.min(demotedLevel + 1, 6);
      lines[i] = `${"#".repeat(extraLevel)}${m[2]}`;
    } else {
      lines[i] = demotedText;
    }
  }
  return lines.join("\n");
}

const PRIMER_LINE_BUDGET: Readonly<Record<string, number>> = {
  orchestrator: 1200,
  analyze: 1200,
  review: 1000,
  "review-auto": 1000,
  implement: 800,
  default: 1200,
};

function renderSizeSignal(primerBody: string, modeId: string | undefined, selectedBudget?: number): string {
  // The final primer is `${body}\n${sizeLine}` — one extra line beyond the body.
  // Report the real line count (body lines + 1 for the size line) so downstream
  // tooling comparing `lines=N` to the file's real line count is not off by one (MIN-2).
  const bodyLines = primerBody.split("\n").length;
  const lines = bodyLines + 1;
  const budget = selectedBudget ?? PRIMER_LINE_BUDGET[modeId ?? "default"] ?? PRIMER_LINE_BUDGET["default"]!;
  const over = lines > budget;
  // MIN-A: compute chars from the FINAL size line length, not the placeholder.
  // The final size line embeds `chars=${chars}` whose digit count depends on chars
  // itself; building the line from a `chars=0` placeholder under-counts by
  // (digitCount - 1). Construct the final line first, then derive chars so it
  // equals the primer's real character count (body + "\n" + final size line).
  const template = (charsValue: string) => `<!--pa:primer-size lines=${lines} chars=${charsValue} mode=${modeId ?? "default"} budget=${budget} over=${over}-->`;
  // Solve for the stable char count: the size line length grows with the digit
  // count of `chars`. Iterate to a fixed point — at most a few passes since each
  // extra digit only adds one char.
  let chars = primerBody.length + 1 + template("0").length;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = primerBody.length + 1 + template(String(chars)).length;
    if (next === chars) break;
    chars = next;
  }
  return template(String(chars));
}

function defaultToolReference(runtime: RuntimeName): string {
  if (runtime === "pi") {
    return [
      "Runtime: Pi via `ppa`.",
      "Use `ppa` for PA platform deployment and workflow commands; it invokes the shared pa-core command set with the canonical `pi` runtime.",
      "Use `ppa serve` for shared Agent API services.",
      "Use the PPA CLI for deployment and resume; the Agent API does not start deployments.",
      TEMPLATE_TOOL_REFERENCE,
    ].join("\n");
  }

  assertSupportedRuntime(runtime);
  if (runtime === "claudecode") {
    return [
      "Runtime: Claude Code via `cpa`.",
      "Use `cpa` in the shell for PA platform workflow commands (`cpa ticket`, `cpa bulletin`, `cpa status`, `cpa registry`); it invokes the shared pa-core command set.",
      "Use only the tools exposed in this Claude Code session. PA skills, when selected, are listed as `pa:<skill>`.",
      "CPA sessions are foreground only and cannot be resumed through PA. The Agent API does not start deployments.",
    ].join("\n");
  }
  return "Use tool availability from the active session as the source of truth.";
}

// --- Shared memory-doc block helper (MIN-4 DRY extraction) ---
// Retained runtime adapters share pointer-vs-full memory-doc rendering;
// each adapter owns its native-loading policy and calls this helper.

export interface MemoryDocEntry {
  path: string;
  content: string;
}

export interface RenderMemoryDocsBlockOptions {
  /** Human-readable retained-runtime label used in pointer/full-injection prose. */
  runtimeLabel: string;
  /** When true, emit path pointers instead of full bodies (runtime loads memory docs natively). */
  pointerMode: boolean;
}

export function renderMemoryDocsBlock(docs: MemoryDocEntry[], opts: RenderMemoryDocsBlockOptions): string | undefined {
  if (docs.length === 0) return undefined;
  if (opts.pointerMode) {
    return [
      "## Memory Docs",
      `The following instruction files are loaded natively by ${opts.runtimeLabel}; the full bodies are not re-injected here. They are listed as path pointers for discoverability. Follow them unless they conflict with this deployment primer.`,
      ...docs.map((doc) => `<memory-doc path="${doc.path}">\n[pointer: loaded natively by ${opts.runtimeLabel} — see file at this path]\n</memory-doc>`),
    ].join("\n\n");
  }
  return [
    "## Memory Docs",
    `The following instruction files were explicitly included to emulate memory for ${opts.runtimeLabel} deployments. Follow them unless they conflict with this deployment primer.`,
    ...docs.map((doc) => `<memory-doc path="${doc.path}">\n${doc.content}\n</memory-doc>`),
  ].join("\n\n");
}

// --- Shared deployment-context env-vars helper (MIN-C DRY extraction) ---
// Both retained runtime adapters inject a `pa_env_vars:`
// subsection into the `<deployment-context>` block. Centralizing the key list
// and the rendering keeps both adapters consistent and avoids drift.

export const PA_ENV_KEYS = [
  "PA_DEPLOYMENT_ID",
  "PA_DEPLOYMENT_DIR",
  "PA_ACTIVITY_LOG",
  "PA_TEAM",
  "PA_MODE",
  "PA_TICKET_ID",
  "PA_REPO",
  "PA_WORKTREE_ROOT",
  "PA_TREEHOUSE_LEASE_ID",
  "PA_TREEHOUSE_LEASE_HOLDER",
  "PA_TICKET_SLOT",
  "PA_REPOSITORY_PERMIT",
  "PA_PROVIDER",
  "PA_MODEL",
  "PA_TEAM_MODEL",
  "PA_AGENT_MODEL",
] as const;

export type PaEnvKey = (typeof PA_ENV_KEYS)[number] | "PA_ROGUE_ONE" | "PA_MAX_RUNTIME";

/**
 * Renders the `pa_env_vars:` subsection for the `<deployment-context>` block.
 * Returns the empty string when no env vars are supplied so the block stays
 * unchanged for adapters that opt out (kept for back-compat). Each key line is
 * `  KEY: value` (empty string when the key is absent), matching the existing
 * original shared format byte-for-byte.
 */
export function renderEnvVarsBlock(envVars: Partial<Record<PaEnvKey, string>> | undefined): string {
  if (!envVars) return "";
  return [
    "pa_env_vars:",
    ...PA_ENV_KEYS.map((key) => `  ${key}: ${envVars[key] ?? ""}`),
    ...(envVars.PA_MAX_RUNTIME !== undefined ? [`  PA_MAX_RUNTIME: ${envVars.PA_MAX_RUNTIME}`] : []),
    ...(envVars.PA_ROGUE_ONE ? [`  PA_ROGUE_ONE: ${envVars.PA_ROGUE_ONE}`] : []),
  ].join("\n");
}
