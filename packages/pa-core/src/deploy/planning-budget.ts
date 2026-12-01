export const DEFAULT_DEPLOY_PLANNING_SECONDS = 3_600;

/** Parse decimal seconds without accepting a fractional value rounded by Number.
 * NaN represents a present but invalid input, not a missing candidate. */
export function parseDeployPlanningSeconds(text: string): number {
  const parts = /^\+?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!parts || parts[0] !== text) return NaN;
  const fraction = parts[2] ?? parts[3] ?? "";
  const digits = `${parts[1] ?? ""}${fraction}`.replace(/^0+/, "");
  if (!digits) return NaN;
  const significant = digits.replace(/0+$/, "");
  const zeros = digits.length - significant.length - fraction.length + Number(parts[4] ?? 0);
  if (!Number.isSafeInteger(zeros) || zeros < 0 || significant.length + zeros > 16) return NaN;
  const seconds = Number(significant + "0".repeat(zeros));
  return isDeployPlanningSeconds(seconds) ? seconds : NaN;
}

export function isDeployPlanningSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export type DeployPlanningBudgetSource = "request" | "mode" | "team" | "environment" | "default";

export function resolveDeployPlanningBudget(input: {
  timeout?: number;
  mode?: { timeout?: number };
  team?: { timeout?: number };
  env?: Record<string, string | undefined>;
} = {}): { seconds: number; source: DeployPlanningBudgetSource } | { invalid: Exclude<DeployPlanningBudgetSource, "default"> } {
  const candidates = [["request", input.timeout], ["mode", input.mode?.timeout], ["team", input.team?.timeout]] as const;
  for (const [source, value] of candidates) {
    if (value !== undefined) return isDeployPlanningSeconds(value) ? { seconds: value, source } : { invalid: source };
  }
  const inherited = (input.env ?? process.env).PA_MAX_RUNTIME;
  if (inherited !== undefined) {
    const seconds = parseDeployPlanningSeconds(inherited);
    return isDeployPlanningSeconds(seconds) ? { seconds, source: "environment" } : { invalid: "environment" };
  }
  return { seconds: DEFAULT_DEPLOY_PLANNING_SECONDS, source: "default" };
}
