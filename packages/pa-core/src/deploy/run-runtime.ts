import type { RuntimeName } from "../types.js";

export const RUN_RUNTIMES: Readonly<Record<string, "cpa" | "ppa">> = { claude: "cpa", claudecode: "cpa", pi: "ppa" };
export function runRuntime(named: string | undefined, configDefault: unknown): RuntimeName | undefined {
  if (named !== undefined && !Object.hasOwn(RUN_RUNTIMES, named)) return undefined;
  return (named ? RUN_RUNTIMES[named] === "ppa" : configDefault === "pi") ? "pi" : "claudecode";
}
