import type { TrackedRuntimeName } from "../types.js";

export const RUN_RUNTIMES: Readonly<Record<string, "cpa" | "ppa" | "cxpa">> = { claude: "cpa", claudecode: "cpa", pi: "ppa", codex: "cxpa" };
export function runRuntime(named: string | undefined, configDefault: unknown): TrackedRuntimeName | undefined {
  if (named !== undefined && !Object.hasOwn(RUN_RUNTIMES, named)) return undefined;
  if (named === "codex") return named;
  return (named ? RUN_RUNTIMES[named] === "ppa" : configDefault === "pi") ? "pi" : "claudecode";
}
