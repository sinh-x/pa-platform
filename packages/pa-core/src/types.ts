// Ported from PA types.ts at frozen PA source on 2026-04-26; runtime adapter fields are additive for pa-platform.

/** Active execution only; persisted runtime metadata is deliberately opaque. */
export type RuntimeName = "pi" | "claudecode";
export type TrackedRuntimeName = RuntimeName | "codex";
export type HistoricalRuntimeName = string;
export type ApiRuntimeName = "pi";
export type DeploymentInvocationChannel = "cli" | "agent-api";
export type ProviderName = string;
export type ModelName = string;

export interface SkillEntry {
  name: string;
  "inject-as": "global-skill" | "shared-skill" | "reference";
}

export type AutonomyLevel = "low" | "medium" | "high";

export interface RuntimeOverrides {
  model?: ModelName;
  provider?: ProviderName;
  autonomy?: AutonomyLevel;
  timeout?: number;
}

export interface DeployMode {
  id: string;
  label: string;
  phone_visible?: boolean;
  objective?: string;
  agents?: string[];
  skills?: SkillEntry[];
  mode_type?: "housekeeping" | "work" | "interactive";
  /** Omitted declarations use managed admission except for legacy compatibility. */
  session_kind?: import("./deploy/session-kind.js").SessionKind;
  requires?: import("./deploy/runtime-profile.js").RuntimeCapabilityId[];
  solo?: boolean;
  model?: ModelName;
  provider?: ProviderName;
  /** Native provider/model preference for tracked Pi runs only. */
  pi_model?: string;
  codex_model?: string;
  agy_model?: string;
  agy_reasoning_effort?: string;
  /** Tracked run only. The winning preference is validated at launch. */
  reasoning_effort?: string;
  /** Mode-level preferred runtime; overrides the team's. */
  runtime?: RuntimeName;
  /** Mode-level Claude Code model; overrides the team's. */
  claudecode_model?: ModelName;
  timeout?: number;
  global_docs?: string[];
  project_guides?: Record<string, string[]>;
  require_ticket?: boolean;
  /** Versioned paired PAPC opt-in; native launch still authenticates the route. */
  document_profile?: "pa-document-package/v1" | "pa-document-workspace/v2" | "pa-document-confirmation/v3" | "pa-document-interactions/v4" | "pa-document-policy/v1" | "pa-readonly-document/v1";
  capability_policy?: import("./mode-capabilities.js").ModeCapabilityPolicy;
}

export interface HierarchyMember {
  role?: string;
  participates_in?: "all" | string[];
}

export interface Hierarchy {
  "team-manager"?: HierarchyMember;
  agents?: Array<{ name: string } & HierarchyMember>;
}

export interface Agent {
  name: string;
  role: string;
  instruction?: string;
  skill?: string;
  model?: ModelName;
}

export interface TeamConfig {
  instruction?: string;
  name: string;
  description: string;
  context?: {
    organization?: string;
    notes?: string;
  };
  variables?: Record<string, string>;
  agents: Agent[];
  objective: string;
  model?: ModelName;
  /** Native provider/model preference for tracked Pi runs only. */
  pi_model?: string;
  codex_model?: string;
  agy_model?: string;
  agy_reasoning_effort?: string;
  /** Tracked run only. The winning preference is validated at launch. */
  reasoning_effort?: string;
  /** Preferred runtime for a generic `pa deploy`; a direct ppa/cpa launch ignores it. */
  runtime?: RuntimeName;
  /** Model used when this team runs on Claude Code (cpa). */
  claudecode_model?: ModelName;
  deploy_modes?: DeployMode[];
  default_mode?: string;
  hierarchy?: Hierarchy;
  timeout?: number;
  global_docs?: string[];
  terse_mode?: boolean;
}

export interface Rating {
  source: "agent" | "system" | "user";
  overall: number;
  productivity?: number;
  quality?: number;
  efficiency?: number;
  insight?: number;
}

export type EvaluatorMetricName =
  | "productivity"
  | "quality"
  | "efficiency"
  | "insight"
  | "human_agency"
  | "evidence_grounding"
  | "instruction_compliance"
  | "user_fit"
  | "risk_handling"
  | "outcome_integrity";

export interface EvaluatorRating {
  source: "system" | "user";
  overall: number;
  metrics: Partial<Record<EvaluatorMetricName, number>>;
}

export interface EvaluatorResult {
  target_deployment_id: string;
  evaluator_deployment_id: string;
  summary?: string;
  report_path?: string;
  evidence_refs: string[];
  findings?: string;
  rating: EvaluatorRating;
  created_at: string;
}

export interface RegistryEvent {
  /** Immutable native selection, not effect authority. */
  mode_capability_binding?: string;
  /** Immutable serialized selection-only context; never a builder capability. */
  ticket_worktree_selection?: string;
  review_checkout?: import("./deploy/correlation.js").ReviewCheckoutCorrelationEvidence;
  deployment_id: string;
  team: string;
  event: "started" | "pid" | "completed" | "crashed" | "amended" | "updated" | "ticket-associated";
  timestamp: string;
  note?: string;
  pid?: number;
  status?: "success" | "partial" | "failed";
  summary?: string;
  log_file?: string;
  primer?: string;
  agents?: string[];
  models?: Record<string, string>;
  error?: string;
  exit_code?: number;
  ticket_id?: string;
  previous_ticket_id?: string | null;
  actor?: string;
  reason?: string;
  provider?: string;
  rating?: Rating;
  objective?: string;
  repo?: string;
  repo_root?: string;
  worktree_root?: string;
  repository_slot?: "orchestrator" | "implement";
  parent_deployment_id?: string;
  builder_authority?: import("./deploy/correlation.js").DeploymentCorrelationEvidence["builderAuthority"];
  treehouse_path?: string;
  treehouse_lease_id?: string;
  treehouse_lease_holder?: string;
  branch_state?: "planned" | "materialized";
  branch_base_sha?: string;
  branch_head_sha?: string;
  ticket_slot_id?: string;
  repository_permit?: 1 | 2 | 3 | 4;
  mode?: string;
  fallback?: boolean;
  resumed_from_deployment_id?: string;
  runtime?: HistoricalRuntimeName;
  binary?: string;
  effective_timeout_seconds?: number;
  /** Native finite-launch evidence on started events only; not a planning input. */
  authority_timeout_seconds?: number;
  rogue_one?: boolean;
  invocation_channel?: DeploymentInvocationChannel;
}

export type TicketAssociatedRegistryEvent = RegistryEvent & {
  event: "ticket-associated";
  previous_ticket_id: string | null;
  ticket_id: string;
  actor: string;
  reason: string;
};

export interface AssociateDeploymentTicketInput {
  deploymentId: string;
  ticketId: string;
  expectedTicketId: string | null;
  actor: string;
  reason: string;
  timestamp?: string;
}

export interface AssociateDeploymentTicketResult {
  deploymentId: string;
  previousTicketId: string | null;
  requestedTicketId: string;
  currentTicketId: string;
  actor: string;
  reason: string;
  writeOccurred: boolean;
}

export interface ReviewAuthorizationClaimInput {
  deploymentId: string;
  authorizationId: string;
  ticketId: string;
  branch: string;
  featureSha: string;
  matrixSource: string;
  matrixAuthoritySha256: string;
  matrixApprovalEvidence: string;
  objective: string;
  claimedAt?: string;
}

export interface ReviewAuthorizationClaim {
  deploymentId: string;
  authorizationId: string;
  ticketId: string;
  branch: string;
  featureSha: string;
  matrixSource: string;
  matrixAuthoritySha256: string;
  matrixApprovalEvidence: string;
  claimedAt: string;
  active: boolean;
}

export interface DeploymentStatus {
  mode_capability_binding?: string;
  /** Immutable serialized selection-only context; absent on ordinary launches. */
  ticket_worktree_selection?: string;
  review_checkout?: import("./deploy/correlation.js").ReviewCheckoutCorrelationEvidence;
  deploy_id: string;
  team: string;
  status: "running" | "success" | "partial" | "failed" | "crashed" | "dead" | "unknown";
  started_at: string;
  completed_at?: string;
  pid?: number;
  agents: string[];
  summary?: string;
  log_file?: string;
  primer?: string;
  ticket_id?: string;
  objective?: string;
  models?: Record<string, string>;
  provider?: string;
  repo?: string;
  repo_root?: string;
  worktree_root?: string;
  repository_slot?: "orchestrator" | "implement";
  parent_deployment_id?: string;
  builder_authority?: import("./deploy/correlation.js").DeploymentCorrelationEvidence["builderAuthority"];
  treehouse_path?: string;
  treehouse_lease_id?: string;
  treehouse_lease_holder?: string;
  branch_state?: "planned" | "materialized";
  branch_base_sha?: string;
  branch_head_sha?: string;
  ticket_slot_id?: string;
  repository_permit?: 1 | 2 | 3 | 4;
  mode?: string;
  fallback?: boolean;
  resumed_from_deployment_id?: string;
  runtime?: HistoricalRuntimeName;
  binary?: string;
  effective_timeout_seconds?: number;
  rogue_one?: boolean;
  invocation_channel?: DeploymentInvocationChannel;
}

export interface ProviderModelTier {
  sonnet?: string;
  opus?: string;
  haiku?: string;
}

export interface ProviderDefaults {
  default_provider?: ProviderName;
  default_model?: ModelName;
  providers?: {
    anthropic?: { base_url?: string; models?: ProviderModelTier };
    minimax?: { base_url?: string; models?: ProviderModelTier };
    openai?: { base_url?: string; models?: ProviderModelTier };
    deepseek?: { base_url?: string; models?: ProviderModelTier };
    "ollama-cloud"?: { base_url?: string; models?: ProviderModelTier };
    factory?: { api_key?: string; base_url?: string };
  };
}

export interface PlatformConfig {
  configDir: string;
  dataDir: string;
  homeDir: string;
  teamsDir: string;
  skillsDir: string;
  repos: Record<string, RepoConfig>;
  provider_defaults?: ProviderDefaults;
  defaults?: {
    runtime?: RuntimeName;
    pi_model?: string;
    codex_model?: string;
    claudecode_model?: string;
    pi?: { provider?: string; model?: string };
    claudecode?: { model?: string };
  };
}

export interface RepoConfig {
  path: string;
  /** Operator-managed pin; source plans/tool arguments cannot select commands. */
  projectCommands?: { manifest: string; sha256: string };
  description?: string;
  prefix?: string;
  mainBranch?: string;
  developBranch?: string;
  featureBranchPattern?: string;
  remote_url?: string;
}
