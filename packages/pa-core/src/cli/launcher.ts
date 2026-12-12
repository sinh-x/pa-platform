#!/usr/bin/env node
// Generic `pa` launcher (PAP-405). `pa deploy <team>` picks the team's preferred
// runtime and hands the unchanged request to that runtime's launcher (ppa or cpa),
// which owns admission and execution. Shared local commands such as `usage`
// run here; runtime commands go to their selected launcher.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.js";
import { resolveDeployMode } from "../deploy/control.js";
import { resolvePreferredRuntime, runtimeBinaryName, type PreferredRuntimeSource } from "../deploy/runtime-config.js";
import { loadTeamConfig } from "../teams/index.js";
import type { RuntimeName } from "../types.js";
import { runSkillsSync } from "./commands/skills-sync.js";
import { normalizeIo } from "./utils.js";

/** Deploy flags that take a value, so the next token is not the team name. */
const VALUE_FLAGS = new Set(["--mode", "--objective", "--objective-file", "--repo", "--ticket", "--timeout", "--provider", "--model", "--team-model", "--agent-model", "--resume", "--runtime"]);

export interface LauncherSelection { runtime: RuntimeName; source: PreferredRuntimeSource; binary: string; args: string[] }

function flagValue(args: readonly string[], name: string): string | undefined {
  for (let index = 0; index < args.length; index++) {
    if (args[index] === name) return args[index + 1];
    if (args[index]!.startsWith(`${name}=`)) return args[index]!.slice(name.length + 1);
  }
  return undefined;
}

function withoutRuntimeFlag(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--runtime") { index++; continue; }
    if (args[index]!.startsWith("--runtime=")) continue;
    result.push(args[index]!);
  }
  return result;
}

function deployTeam(args: readonly string[]): string | undefined {
  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (VALUE_FLAGS.has(arg)) { index++; continue; }
    if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

/** Pure selection: which launcher runs this command line, and why. Throws on an invalid runtime or team. */
export function selectLauncher(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): LauncherSelection {
  const requested = flagValue(argv, "--runtime");
  const configDefault = loadConfig().defaults?.runtime;
  const teamName = argv[0] === "deploy" ? deployTeam(argv) : undefined;
  let selection: { runtime: RuntimeName; source: PreferredRuntimeSource };
  if (teamName) {
    const team = loadTeamConfig(teamName);
    const mode = resolveDeployMode(team, flagValue(argv, "--mode"));
    selection = resolvePreferredRuntime({ requested, team, mode, configDefault });
  } else selection = resolvePreferredRuntime({ requested, configDefault });
  const name = runtimeBinaryName(selection.runtime);
  // PA_PPA_BIN / PA_CPA_BIN let a packaged install pin sibling launchers.
  const binary = env[`PA_${name.toUpperCase()}_BIN`] || name;
  return { ...selection, binary, args: withoutRuntimeFlag(argv) };
}

/** Runtime words `pa run` accepts, and the launcher each one uses. */
export const RUN_RUNTIMES: Readonly<Record<string, "cpa" | "ppa">> = { claude: "cpa", claudecode: "cpa", pi: "ppa" };

/**
 * `pa run [claude|pi] ...`: the thin tracked launch (PAP-419). Without a runtime
 * word it uses the configured default runtime, or Claude Code when none is set.
 */
export function selectRun(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, configDefault?: string): { binary: string; args: string[] } | { error: string } {
  const named = argv[1] !== undefined && argv[1] !== "help" && !argv[1].startsWith("-") ? argv[1] : undefined;
  if (named !== undefined && !Object.hasOwn(RUN_RUNTIMES, named)) {
    return { error: `Session not started: ${named.slice(0, 40)} is not a runtime pa run knows. Use pa run claude or pa run pi.` };
  }
  const name = named !== undefined ? RUN_RUNTIMES[named]! : configDefault === "pi" ? "ppa" : "cpa";
  // PA_PPA_BIN / PA_CPA_BIN let a packaged install pin sibling launchers.
  return { binary: env[`PA_${name.toUpperCase()}_BIN`] || name, args: ["run", ...argv.slice(named === undefined ? 1 : 2)] };
}

export async function runLauncher(argv: readonly string[]): Promise<number> {
  if (argv[0] === "usage") {
    // The runtime flag selects saved sessions, not a child launcher (PAP-404).
    const { runUsageCommand } = await import("../usage/command.js");
    return runUsageCommand(argv.slice(1), normalizeIo(), { binaryName: "pa" });
  }
  if (argv[0] === "sync") return runSkillsSync(argv.slice(1));
  if (argv[0] === "run") {
    let configDefault: string | undefined;
    // An unreadable configuration does not stop a tracked launch; Claude Code is used.
    try { configDefault = loadConfig().defaults?.runtime; } catch { configDefault = undefined; }
    const run = selectRun(argv, process.env, configDefault);
    if ("error" in run) { process.stderr.write(`${run.error}\n`); return 1; }
    const result = spawnSync(run.binary, run.args, { stdio: "inherit" });
    if (result.error) {
      process.stderr.write(`Session not started: ${run.binary} could not be run (${result.error.message}). Install it or put it on PATH, then retry.\n`);
      return 127;
    }
    return result.status ?? 1;
  }
  let selection: LauncherSelection;
  try { selection = selectLauncher(argv); }
  catch (error) {
    process.stderr.write(`Command not started: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (argv[0] === "deploy" && !argv.includes("--help") && !argv.includes("-h")) process.stderr.write(`Runtime: ${selection.runtime} (from ${selection.source}); running ${selection.binary}\n`);
  const result = spawnSync(selection.binary, selection.args, { stdio: "inherit" });
  if (result.error) {
    process.stderr.write(`Command not started: ${selection.binary} could not be run (${result.error.message}). Install it or put it on PATH, then retry.\n`);
    return 127;
  }
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await runLauncher(process.argv.slice(2));
