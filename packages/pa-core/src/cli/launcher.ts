#!/usr/bin/env node
// Generic `pa` launcher (PAP-405). `pa deploy <team>` picks the team's preferred
// runtime and hands the unchanged request to that runtime's launcher (ppa or cpa),
// which owns admission and execution. Shared local commands such as `usage`
// run here; runtime commands go to their selected launcher.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runRuntime } from "../deploy/run-runtime.js";
export { RUN_RUNTIMES } from "../deploy/run-runtime.js";
import { loadConfig } from "../config.js";
import { resolveDeployMode } from "../deploy/control.js";
import { resolvePreferredRuntime, runtimeBinaryName, type PreferredRuntimeSource } from "../deploy/runtime-config.js";
import { loadTeamConfig } from "../teams/index.js";
import type { RuntimeName } from "../types.js";
import { runSkillsSync } from "./commands/skills-sync.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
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
  // For delegate the option selects the child. The configured launcher
  // must pass it intact to the Manager operation, including Codex.
  const childSelector = argv[0] === "delegate";
  const requested = childSelector ? undefined : flagValue(argv, "--runtime");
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
  return { ...selection, binary, args: childSelector ? [...argv] : withoutRuntimeFlag(argv) };
}

/**
 * `pa run [claude|pi|codex|agy] ...`: the thin tracked launch (PAP-419). Without a runtime
 * word it uses the configured default runtime, or Claude Code when none is set.
 */
export function selectRun(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, configDefault?: string): { binary: string; args: string[] } | { adapter: "agy"; args: string[] } | { error: string } {
  const named = argv[1] !== undefined && argv[1] !== "help" && !argv[1].startsWith("-") ? argv[1] : undefined;
  if (named === "agy") return { adapter: "agy", args: argv.slice(2) };
  const runtime = runRuntime(named, configDefault);
  if (!runtime) {
    return { error: "Session did not start.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "PA could not select a runtime", source: "Tracked launcher",
      reason: "The requested runtime is unknown",
      correction: "Check the selector against pa run pi, pa run claude or pa run codex. For agy use pa run agy --help. Impact: read-only. Actor: operator. Approval: none. Prerequisite: the original command",
      resumeAction: "Retry with a supported selector. PA checks the launch again",
    }) };
  }
  const name = runtime === "codex" ? "cxpa" : runtimeBinaryName(runtime);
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
    try { if (argv[1] !== "agy") configDefault = loadConfig().defaults?.runtime; } catch { configDefault = undefined; }
    const run = selectRun(argv, process.env, configDefault);
    if ("error" in run) { process.stderr.write(`${run.error}\n`); return 1; }
    if ("adapter" in run) return (await import("../deploy/agy-run.js")).runAgy(run.args);
    const result = spawnSync(run.binary, run.args, { stdio: "inherit" });
    if (result.error && argv[1] === "codex") {
      process.stderr.write("Codex session did not start.\n" + formatBoundedFiveFieldDiagnostic({
        condition: "PA could not run its Codex adapter", source: "Tracked launcher",
        reason: "The cxpa executable could not be started",
        correction: "Ask the installation owner to check cxpa. Impact: none. Actor: operator. Approval: none to ask. Prerequisite: failed launch",
        resumeAction: "After the adapter is available, retry pa run codex. PA checks the launch again",
      }) + "\n");
      return 127;
    }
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
