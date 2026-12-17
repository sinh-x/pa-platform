// Tracked launches only. The requested level says nothing about what the runtime applies.
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, sep } from "node:path";
import { formatBoundedFiveFieldDiagnostic, MAX_REPOSITORY_DIAGNOSTIC_CHARS } from "../repos.js";
import type { DeployMode, TeamConfig, TrackedRuntimeName } from "../types.js";
import { trackedNativeOptions } from "./tracked-native-options.js";

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];
export const TRACKED_EFFORT_HELP = [
  "  --effort <level>    Request low, medium, high, xhigh or max for this run.",
  "                      Otherwise use the mode, team, or configured runtime default.",
  "                      Tracked run only; does not change managed deploy.",
].join("\n");

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return REASONING_EFFORTS.some(level => level === value);
}

export interface TrackedEffort { readonly level: ReasoningEffort; readonly source: "launch override" | "mode" | "team" | "runtime default" }
export type TrackedEffortIssue = "missing" | "invalid" | "duplicate" | "mode" | "team" | "native" | "conflict" | "suffix" | "list" |
  "runtime default" | "pair-effort" | "unstable-model" | "executable" | "unsupported" | "evidence" | "codex-config";

type Selection = { effort?: TrackedEffort } | { issue: TrackedEffortIssue };
interface Model { readonly model?: string; readonly provider?: string }
interface Request { readonly effort?: ReasoningEffort; readonly model?: string; readonly passthrough: readonly string[] }

function nativeLevel(runtime: TrackedRuntimeName, value: unknown): boolean {
  return isReasoningEffort(value) || runtime === "pi" && (value === "off" || value === "minimal");
}
function piEffortSuffix(model?: string): boolean {
  const colon = model?.lastIndexOf(":") ?? -1;
  return colon > 0 && nativeLevel("pi", model!.slice(colon + 1));
}

export function resolveTrackedEffort(runtime: TrackedRuntimeName, request: Request, model: Model, team?: TeamConfig, mode?: DeployMode,
    defaults?: { required: boolean; effort: unknown }): Selection {
  const native = trackedNativeOptions(runtime, request.passthrough);
  const levels = native.get(runtime === "pi" ? "--thinking" : "--effort") ?? [];
  const nativeModels = native.get("--model") ?? [];
  const nativeSuffixes = runtime === "pi" ? nativeModels.filter(piEffortSuffix).length : 0;
  const paModelSuffix = runtime === "pi" && piEffortSuffix(model.model);
  const nativeCount = levels.length + nativeSuffixes + Number(paModelSuffix);
  if (nativeCount > 1) return { issue: "conflict" };
  if (levels.length && !nativeLevel(runtime, levels[0])) return { issue: "native" };
  if (request.effort !== undefined && nativeCount) return { issue: "conflict" };
  if (levels.length || nativeSuffixes || paModelSuffix && piEffortSuffix(request.model)) return {};

  const source = request.effort !== undefined ? "launch override" : mode?.reasoning_effort !== undefined ? "mode" :
    team?.reasoning_effort !== undefined ? "team" : "runtime default";
  const level = request.effort ?? mode?.reasoning_effort ?? team?.reasoning_effort ?? defaults?.effort;
  if (level === undefined) return defaults?.required && !paModelSuffix ? { issue: "pair-effort" } : {};
  if (!isReasoningEffort(level)) return { issue: source === "launch override" ? "invalid" : source };
  if (paModelSuffix) return { issue: "suffix" };
  if (runtime === "pi" && !nativeModels.length && native.get("--models")?.some(list => list?.split(",").some(item => piEffortSuffix(item.trim())))) {
    return { issue: "list" };
  }
  return { effort: { level, source } };
}

/** For capability matching only; do not use these observations to rebuild native argv. */
export function effortModel(runtime: TrackedRuntimeName, args: readonly string[], resolved: Model): Model {
  if (runtime === "codex") return resolved;
  const native = trackedNativeOptions(runtime, args);
  const models = native.get("--model") ?? [];
  if (models.length > 1) return {};
  let model = models[0] ?? resolved.model;
  if (!model || !/^[A-Za-z0-9][A-Za-z0-9._/:\[\]-]{0,127}$/.test(model)) return {};
  if (runtime === "claudecode") return { model, provider: "anthropic" };
  const providers = native.get("--provider") ?? [];
  if (providers.length > 1) return {};
  let provider = providers[0] ?? resolved.provider;
  if (models.length && model.includes("/")) {
    const slash = model.indexOf("/");
    const qualified = model.slice(0, slash);
    if (provider && provider !== qualified) return {};
    provider = qualified;
    model = model.slice(slash + 1);
  }
  return { model, provider };
}

export interface TrackedExecutable { readonly path: string; readonly stamp: string }

/** Never skip a relative search entry when the launch might change directories. */
export function bindTrackedExecutable(binary: string, cwd: string, env: NodeJS.ProcessEnv, mayChangeCwd: boolean): TrackedExecutable | undefined {
  const explicit = isAbsolute(binary) || binary.includes(sep);
  const roots = explicit ? [""] : env.PATH?.split(delimiter) ?? [];
  for (const root of roots) {
    if (mayChangeCwd && !(explicit ? isAbsolute(binary) : isAbsolute(root))) return;
    const path = explicit || !root ? binary : `${root}${sep}${binary}`;
    try {
      // Do not normalize through symlink/.. lexically; resolve the same path the OS would execute.
      const physical = realpathSync.native(isAbsolute(path) ? path : `${cwd}${sep}${path}`);
      accessSync(physical, constants.X_OK);
      const stat = statSync(physical, { bigint: true });
      if (stat.isFile()) return { path: physical, stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` };
    } catch { /* Try the next PATH entry. */ }
  }
}

export interface TrackedEffortContext {
  readonly executable: TrackedExecutable;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly headless: boolean;
  readonly ticketWorktree: boolean;
  readonly model: Model;
  readonly effort: TrackedEffort;
  readonly nativeArgs: readonly string[];
}

/** Internal adapter evidence only, never deserialized from caller flags, team YAML or env.
 * The owner must know the active policy/catalog applies to this launch (including a possible checkout change).
 * A bundled catalog alone cannot establish what a user-selected provider/catalog advertises. */
export interface TrackedEffortEvidence {
  readonly executable: TrackedExecutable;
  readonly defaultModel?: { readonly withoutEffort: string; readonly withEffort: string };
  readonly model?: { readonly id: string; readonly provider?: string; readonly levels: readonly ReasoningEffort[] };
}
export type TrackedEffortEvidenceReader = (context: TrackedEffortContext) => TrackedEffortEvidence | undefined;

export function checkTrackedEffort(runtime: TrackedRuntimeName, executable: TrackedExecutable | undefined,
    context: Omit<TrackedEffortContext, "executable">, pinnedModel: boolean, read?: TrackedEffortEvidenceReader): TrackedEffortIssue | undefined {
  if (runtime === "codex" && !executable) return "executable";
  let evidence: TrackedEffortEvidence | undefined;
  if (executable && read) {
    evidence = read({ ...context, executable });
    if (evidence?.executable.path !== executable.path || evidence.executable.stamp !== executable.stamp) evidence = undefined;
  }
  if (runtime === "codex" && !pinnedModel &&
      (!evidence?.defaultModel?.withoutEffort || evidence.defaultModel.withEffort !== evidence.defaultModel.withoutEffort)) return "unstable-model";
  const model = context.model.model ?? evidence?.defaultModel?.withEffort;
  if (evidence?.model && evidence.model.id === model && evidence.model.provider === context.model.provider &&
      !evidence.model.levels.includes(context.effort.level)) return "unsupported";
}

export function requestedEffortText(effort: TrackedEffort): string {
  return `Requested effort: ${effort.level} (${effort.source}). Runtime acceptance and effective effort are unverified.`;
}

/** Only closed, trusted causes enter the human diagnostic. No raw arguments, config values or exceptions. */
export function trackedEffortNotStarted(runtime: TrackedRuntimeName, issue: TrackedEffortIssue, level?: ReasoningEffort): string {
  const native = runtime === "pi" ? "Pi --thinking or a model suffix" : "Claude Code --effort";
  const levels = REASONING_EFFORTS.join(", ");
  const [reason, correction] = ({
    missing: ["PA --effort needs a level", `Check the supported levels: ${levels}`],
    invalid: ["PA --effort is not a supported level", `Check the supported levels: ${levels}`],
    duplicate: ["PA --effort was supplied more than once", "Review the original options and keep one --effort"],
    mode: ["The selected mode's reasoning_effort is invalid", `Review its value against ${levels}; removing the key restores inheritance`],
    team: ["The team's reasoning_effort is invalid", `Review its value against ${levels}; removing the key restores inheritance`],
    "runtime default": ["The configured default effort is invalid", `Set defaults.${runtime}_reasoning_effort to one of: ${levels}`],
    "pair-effort": ["The tracked launch requires a reasoning level, but none was selected", `Set defaults.${runtime}_reasoning_effort or supply --effort for this launch`],
    native: ["The native effort option has a missing or invalid value", `Check the runtime's help for ${runtime === "pi" ? "--thinking" : "--effort"}`],
    conflict: [`More than one effort selector is present (${native}, or PA --effort)`, "Review the original options and keep one effort selector"],
    suffix: ["The resolved Pi model suffix and the PA setting both select effort", "Review the Pi model setting and use either a suffix or a PA effort setting, not both"],
    list: ["The Pi model cycling list can also select a startup effort", "Review the list and select one startup model without an effort suffix when requesting PA effort"],
    "unstable-model": ["A Codex effort override may change its default model; PA could not verify the model would stay the same", "Identify the intended model to use with --model, or omit the effort request to keep Codex defaults"],
    executable: ["PA could not identify the Codex executable before selecting the launch directory", "Ask the installation owner for a stable absolute Codex executable path"],
    unsupported: [`The selected model does not support ${isReasoningEffort(level) ? level : "the requested effort"} on this runtime`, "Check the levels supported by the selected model and choose one of them"],
    evidence: ["PA could not complete the effort compatibility check", "Ask the installation owner to check reasoning effort support for this runtime"],
    "codex-config": ["PA could not verify that this Codex executable accepts a reasoning effort override", "Ask the installation owner to check whether the installed Codex help advertises -c or --config"],
  } as const)[issue];
  const headline = "Session did not start. PA could not use the requested reasoning effort.\n";
  const asking = issue === "executable" || issue === "evidence" || issue === "codex-config";
  return headline + formatBoundedFiveFieldDiagnostic({
    condition: "PA did not start a session or record a deployment",
    source: asking || issue === "unstable-model" || issue === "unsupported" ? "Tracked runtime compatibility check" : "Tracked effort selection",
    reason,
    correction: `${correction}. Impact: ${asking ? "none" : "read-only"}. Actor: operator. Approval: none ${asking ? "to ask" : "for inspection"}. Prerequisite: the original launch request`,
    resumeAction: "Retry after correcting or removing the effort request. PA checks launch admission again",
  }, MAX_REPOSITORY_DIAGNOSTIC_CHARS - headline.length - 1); // Reserve the CLI's trailing newline as well.
}
