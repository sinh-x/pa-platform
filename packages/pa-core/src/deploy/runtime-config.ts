import type { DeployRequest } from "./control.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import type { DeployMode, ModelName, ProviderName, RuntimeName, RuntimeOverrides, TeamConfig } from "../types.js";

const RETIRED_RUNTIMES = new Set<unknown>(["opencode", "droid", "opa", "dpa"]);
/** Runtimes admitted for CLI foreground execution. Each has exactly one launcher binary. */
const RUNTIME_BINARIES: Readonly<Record<RuntimeName, string>> = Object.freeze({ pi: "ppa", claudecode: "cpa" });

export function isSupportedRuntime(runtime: unknown): runtime is RuntimeName {
  return typeof runtime === "string" && Object.hasOwn(RUNTIME_BINARIES, runtime);
}

/** The single launcher binary that may start deployments for a runtime. */
export function runtimeBinaryName(runtime: RuntimeName): string {
  assertSupportedRuntime(runtime);
  return RUNTIME_BINARIES[runtime];
}

/** Reverse lookup for CLI admission; undefined means the binary cannot start deployments. */
export function runtimeForBinary(binaryName: string): RuntimeName | undefined {
  return (Object.keys(RUNTIME_BINARIES) as RuntimeName[]).find(runtime => RUNTIME_BINARIES[runtime] === binaryName);
}

export type PreferredRuntimeSource = "cli" | "mode" | "team" | "config" | "default";

/**
 * Runtime for a generic launch: explicit choice, then mode, team and platform
 * config. A direct `ppa`/`cpa` launch does not call this; the binary decides.
 */
export function resolvePreferredRuntime(input: { requested?: unknown; team?: Pick<TeamConfig, "runtime">; mode?: Pick<DeployMode, "runtime">; configDefault?: unknown }): { runtime: RuntimeName; source: PreferredRuntimeSource } {
  const candidates = [["cli", input.requested], ["mode", input.mode?.runtime], ["team", input.team?.runtime], ["config", input.configDefault]] as const;
  for (const [source, value] of candidates) {
    if (value === undefined) continue;
    assertSupportedRuntime(value);
    return { runtime: value, source };
  }
  return { runtime: "pi", source: "default" };
}

/** Claude Code model configured for a team/mode, before any runtime default. */
export function configuredClaudeCodeModel(team: Pick<TeamConfig, "claudecode_model"> | undefined, mode: Pick<DeployMode, "claudecode_model"> | undefined): { model: string; source: "mode" | "team" } | undefined {
  if (mode?.claudecode_model) return { model: mode.claudecode_model, source: "mode" };
  if (team?.claudecode_model) return { model: team.claudecode_model, source: "team" };
  return undefined;
}

type RuntimeBlockerHeadline = "Deployment not started" | "Session not started" | "Session not resumed" | "Session not registered";

function runtimeBlocker(headline: RuntimeBlockerHeadline, source: string, reason: string, resumeAction: string): string {
  const header = `${headline}: ${reason}.\n`;
  return header + formatBoundedFiveFieldDiagnostic({
    condition: `${headline}; no runtime process was started`, source, reason,
    correction: "Ask the platform operator to review the supported PPA CLI route (impact: none; actor: requesting user; no approval to ask; prerequisite: retain the original request and any existing record)",
    resumeAction,
  }, 2000 - header.length);
}

export function apiExecutionBlocker(headline: RuntimeBlockerHeadline, runtime: unknown): string {
  const reason = runtime === "pi" ? "the Agent API has no qualified Pi execution route"
    : runtime === "claudecode" ? "the Agent API has no qualified Claude Code execution route"
    : RETIRED_RUNTIMES.has(runtime) ? "the requested runtime is retired"
    : runtime === undefined ? "the former implicit runtime is no longer available" : "the runtime selection is invalid";
  return runtimeBlocker(headline, "Agent API runtime boundary", reason,
    "Do not retry execution through the API; separately request an eligible PPA CLI action, which will run admission checks again");
}

/** Validate untyped internal callers as well as public request parsers. Never infer a runtime. */
export function assertSupportedRuntime(runtime: unknown): asserts runtime is RuntimeName {
  if (isSupportedRuntime(runtime)) return;
  throw new Error(runtimeBlocker("Deployment not started", "Active runtime admission",
    RETIRED_RUNTIMES.has(runtime) ? "the configured runtime is retired" : "only an explicit supported runtime (pi or claudecode) is accepted",
    "Retry only with a supported runtime configuration; admission will be checked again"));
}

export function assertMatchingRuntime(runtime: unknown, expected: RuntimeName): void {
  assertSupportedRuntime(expected);
  assertSupportedRuntime(runtime);
  if (runtime !== expected) throw new Error(runtimeBlocker("Deployment not started", "Active runtime admission",
    "the requested runtime does not match the launching adapter",
    "Retry with the launcher that owns the requested runtime; admission will be checked again"));
}

/** A recorded retired or unknown runtime cannot be turned into Pi by a request. */
export function assertPiResumeRuntime(runtime: unknown): void {
  if (runtime === "pi") return;
  throw new Error(runtimeBlocker("Session not resumed", "Retained runtime identity check",
    RETIRED_RUNTIMES.has(runtime) ? "this session belongs to a retired runtime" : "the retained session is not verified as Pi",
    "Preserve the record unchanged; only an eligible session recorded as Pi can continue, subject to admission checks"));
}

export type RuntimeConfigSource = "cli" | "mode" | "default" | "fallback";

/**
 * The single provider/model result consumed by runtime adapters.
 *
 * `default` means that neither the selected mode nor the CLI supplied a pair;
 * the adapter may fill its documented default at that boundary. The object is
 * frozen so later consumers cannot accidentally drift from the resolved pair.
 */
export interface EffectiveRuntimeConfig extends Readonly<RuntimeOverrides> {
  readonly provider?: ProviderName;
  readonly model?: ModelName;
  readonly source: RuntimeConfigSource;
  /** Redacted diagnostic explaining why the adapter selected its default. */
  readonly warning?: string;
}

/** Alias emphasizing that this is the shared resolution contract. */
export type EffectiveRuntimeResolution = EffectiveRuntimeConfig;

export interface RuntimeConfigResolutionInput {
  runtime: RuntimeName;
  request: Pick<DeployRequest, "provider" | "model" | "teamModel">;
  team: TeamConfig;
  mode?: DeployMode;
  /** Adapter-owned defaults and non-pair runtime settings. */
  local?: RuntimeOverrides;
  /** Reject CLI overrides unless provider and model are both explicit. */
  requireCompleteCliPair?: boolean;
}

export function resolveRuntimeConfig(input: RuntimeConfigResolutionInput): EffectiveRuntimeConfig {
  assertSupportedRuntime(input.runtime);
  const modeProvider = input.mode?.provider;
  const modeModel = input.mode?.model;
  if ((modeProvider === undefined) !== (modeModel === undefined)) {
    throw new Error("Selected deploy mode provider/model must both be present or both be absent; configure deploy_modes[].provider and deploy_modes[].model together.");
  }

  const cliProvider = input.request.provider;
  const cliModel = input.request.model ?? input.request.teamModel;
  const hasCliOverride = cliProvider !== undefined || cliModel !== undefined;
  if (input.requireCompleteCliPair && hasCliOverride && (cliProvider === undefined || cliModel === undefined)) {
    const missing = cliProvider === undefined ? "provider" : "model";
    const supplied = cliProvider === undefined ? "model" : "provider";
    throw new Error(`CLI provider/model override is incomplete: --${missing} is required when --${supplied} is supplied.`);
  }
  const provider = cliProvider ?? modeProvider ?? input.local?.provider;
  const model = cliModel ?? modeModel ?? input.local?.model;
  const source: RuntimeConfigSource = hasCliOverride ? "cli" : modeProvider !== undefined ? "mode" : "default";

  return Object.freeze({
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(input.local?.autonomy !== undefined ? { autonomy: input.local.autonomy } : {}),
    ...(input.local?.timeout !== undefined ? { timeout: input.local.timeout } : {}),
    source,
  });
}

/**
 * Keep adapter fallback diagnostics safe even when a caller bypasses the CLI's
 * identifier validation (for example, an Agent API or direct hook caller).
 */
export function redactDiagnostic(value: string, secrets: string[] = []): string {
  let result = value;
  for (const secret of secrets) if (secret) result = result.split(secret).join("[REDACTED]");
  return result
    .replace(/bearer\s+\S+/gi, "[REDACTED]")
    .replace(/\b(?:sk|fk)-[A-Za-z0-9][A-Za-z0-9_-]{15,}\b/gi, "[REDACTED]")
    .replace(/\b(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*[^\s]+/gi, "[REDACTED]");
}

export function formatRuntimePair(provider?: string, model?: string): string {
  return `${provider ?? "(unset)"}/${model ?? "(unset)"}`;
}

/** Bare model ids are adapter-local; qualified ids must name an accepted provider namespace. */
export function modelMatchesProvider(model: string | undefined, namespaces: readonly string[]): boolean {
  if (!model?.includes("/")) return true;
  return namespaces.includes(model.slice(0, model.indexOf("/")));
}
