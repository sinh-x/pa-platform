// Thin tracked launch (PAP-419). `cpa run` records a Claude Code session and
// shares team instructions and skills with it. It decides nothing else: no
// admission, leases, isolation or tool denials. A problem with recording or with
// optional configuration is reported and the session still starts.
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  PA_PI_EXECUTION_MODE_ENV, appendActivityEvent, clearPiForegroundCompletion, createActivityEvent, emitPidEvent, emitStartedEvent,
  ensureDeployDir, formatBoundedFiveFieldDiagnostic, generatePrimer, getDeployPaths, getDeploymentEvents, getSkillsDir, loadTeamConfig,
  readPiForegroundCompletion, reconcileTerminalRegistryEvent,
  type DeployMode, type RegistryEvent, type TeamConfig,
} from "@pa-platform/pa-core";
import { CLAUDE_BINARY_ENV, CLAUDE_SESSION_FILE, runInherited, type ClaudeRunner } from "./adapter.js";
import { writeClaudeEnvelope } from "./envelope.js";

/** Set for a `cpa run` session: the bridge hook records activity and never denies a tool call. */
export const PA_TRACK_ONLY_ENV = "PA_TRACK_ONLY";
/** Registry team label for a session started without `--team`. */
export const UNASSIGNED_TEAM = "general";
const KICKOFF_PROMPT = "Begin the work described in your system prompt.";
const VALUE_FLAGS = new Set(["--team", "--mode", "--ticket", "--objective", "--model"]);

export interface RunRequest { team?: string; mode?: string; ticket?: string; objective?: string; model?: string; dryRun: boolean; passthrough: string[] }
export interface RunIo { stdout(line: string): void; stderr(line: string): void }
export interface RunDependencies { run?: ClaudeRunner; io?: RunIo; cwd?: string; env?: NodeJS.ProcessEnv; binary?: string; hookScriptPath?: string }

export const RUN_HELP = [
  "Usage: cpa run [options] [-- <claude arguments>]",
  "",
  "Start Claude Code in the current directory and record the session in the PA registry.",
  "The session uses your own Claude Code settings, tools and permissions. PA only tracks it",
  "and shares the selected team instructions and skills.",
  "",
  "Options:",
  "  --team <name>       Share this team's instructions and skills",
  "  --mode <id>         Team mode (default: the team's default mode)",
  "  --ticket <id>       Link the session to a ticket",
  "  --objective <text>  What this session is for",
  "  --model <name>      Claude model",
  "  --dry-run           Show the command and write the primer; start and record nothing",
  "",
  "Examples:",
  "  cpa run --ticket PAP-419 --objective \"Continue the thin launch\"",
  "  cpa run --team builder --mode implement --ticket PAP-419",
].join("\n");

export function parseRunArgs(argv: readonly string[]): RunRequest | { help: true } | { error: string } {
  const request: RunRequest = { dryRun: false, passthrough: [] };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") { request.passthrough = argv.slice(index + 1); break; }
    if (arg === "--help" || arg === "-h" || arg === "help") return { help: true };
    if (arg === "--dry-run") { request.dryRun = true; continue; }
    const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (!VALUE_FLAGS.has(name)) return { error: `the option ${name.slice(0, 40)} is not a cpa run option` };
    const value = inline ?? argv[++index];
    if (value === undefined || value === "") return { error: `the option ${name} needs a value` };
    if (name !== "--objective" && !/^[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$/.test(value)) return { error: `the value of ${name} may hold only letters, digits and . _ / : -` };
    request[name.slice(2) as "team" | "mode" | "ticket" | "objective" | "model"] = value;
  }
  if (request.mode && !request.team) return { error: "--mode needs --team" };
  return request;
}

function notStarted(reason: string, correction: string): string {
  return "Session not started: no Claude Code process was started and nothing was recorded.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "Session not started", source: "cpa run argument and team selection", reason,
    correction: `${correction} (impact: none; actor: requesting user; no approval to ask; prerequisite: none)`,
    resumeAction: "run cpa run again with the corrected options",
  });
}

function short(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

function gitRoot(cwd: string): string | undefined {
  try { return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined; }
  catch { return undefined; }
}

function closingInstructions(deploymentId: string): string {
  return [
    "## Recording this session",
    `PA tracks this session as deployment ${deploymentId}. PA does not restrict it: use your normal tools and judgment.`,
    "Use `cpa` in the shell for PA commands, for example `cpa ticket show <id>`, `cpa ticket comment`, `cpa status`.",
    "When the work is finished, write the session log (see the pa-session-log skill when it is available), then record the outcome:",
    `  cpa registry complete ${deploymentId} --status success|partial|failed --summary "<one line>" --log-file <session log path>`,
  ].join("\n");
}

function contextBlock(input: { deploymentId: string; team: string; mode?: string; ticket?: string; cwd: string; objective?: string }): string {
  return `<deployment-context>\ndeployment_id: ${input.deploymentId}\nteam_name: ${input.team}\nmode: ${input.mode ?? "default"}\nticket_id: ${input.ticket ?? "none"}\ncwd: ${input.cwd}\nrepo: ${input.cwd}\nobjective: ${input.objective ?? "none"}\n</deployment-context>`;
}

/** Primer for a session without a team, or when the team primer could not be built. */
function plainPrimer(input: { deploymentId: string; team: string; mode?: string; ticket?: string; cwd: string; objective?: string }): string {
  return ["# PA Session Primer", "", "Runtime: claudecode", `Team: ${input.team}`, `Mode: ${input.mode ?? "default"}`, "", `> **Ticket:** ${input.ticket ?? "none"}`, "",
    ...(input.objective ? ["## Objective", input.objective, ""] : []), contextBlock(input), "", closingInstructions(input.deploymentId), ""].join("\n");
}

/** Publish exactly one terminal event: the agent's own completion wins; otherwise the exit decides. */
export function finalizeTrackedSession(input: { deploymentId: string; team: string; deployDir: string; exitCode: number; errorMessage?: string; signal?: string }): RegistryEvent {
  const base = { deployment_id: input.deploymentId, team: input.team, timestamp: new Date().toISOString() };
  const staged = readPiForegroundCompletion(input.deployDir);
  let event: RegistryEvent;
  if (staged && staged.deploymentId === input.deploymentId) {
    event = { ...base, event: "completed", status: staged.status, summary: staged.summary ?? `cpa session ${staged.status}`, exit_code: staged.status === "failed" ? 1 : 0,
      ...(staged.logFile ? { log_file: staged.logFile } : {}), ...(staged.rating ? { rating: staged.rating } : {}) };
  } else if (input.exitCode === 0 && !input.signal && !input.errorMessage) {
    event = { ...base, event: "completed", status: "partial", summary: "Session ended without a completion record. CPA recorded a partial outcome.", exit_code: 0, fallback: true };
  } else {
    const cause = input.errorMessage ? short(input.errorMessage) : input.signal ? `Claude Code was stopped by ${input.signal}` : `Claude Code exited with code ${input.exitCode}`;
    event = { ...base, event: "crashed", error: cause, exit_code: input.exitCode || 1 };
  }
  const hasTerminal = getDeploymentEvents(input.deploymentId).some(row => row.event === "completed" || row.event === "crashed");
  if (!hasTerminal) reconcileTerminalRegistryEvent(event);
  return event;
}

export async function runTrackedClaude(argv: readonly string[], deps: RunDependencies = {}): Promise<number> {
  const io = deps.io ?? { stdout: line => process.stdout.write(`${line}\n`), stderr: line => process.stderr.write(`${line}\n`) };
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const parsed = parseRunArgs(argv);
  if ("help" in parsed) { io.stdout(RUN_HELP); return 0; }
  if ("error" in parsed) { io.stderr(notStarted(parsed.error, "run cpa run --help to see the options")); return 1; }

  let team: TeamConfig | undefined, mode: DeployMode | undefined;
  if (parsed.team) {
    try { team = loadTeamConfig(parsed.team); }
    catch { io.stderr(notStarted(`the team ${parsed.team} is not in the PA configuration`, "run cpa teams to list the teams, or leave --team out")); return 1; }
    const modeId = parsed.mode ?? team.default_mode;
    mode = modeId ? team.deploy_modes?.find(entry => entry.id === modeId) : undefined;
    if (parsed.mode && !mode) { io.stderr(notStarted(`the team ${team.name} has no mode ${parsed.mode}`, `run cpa deploy ${team.name} --list-modes to list its modes, or leave --mode out`)); return 1; }
  }
  const teamName = team?.name ?? UNASSIGNED_TEAM;
  const ticket = parsed.ticket ?? (env["PA_TICKET_ID"] || undefined);
  const deploymentId = `d-${randomBytes(3).toString("hex")}`;
  const deployDir = ensureDeployDir(deploymentId);
  const paths = getDeployPaths(deploymentId);
  const identity = { deploymentId, team: teamName, mode: mode?.id, ticket, cwd, objective: parsed.objective };

  // Shared instructions and skills. A missing skill or an unreadable team file is reported, not fatal.
  const skills: Array<{ name: string; path: string }> = [];
  for (const skill of mode?.skills ?? []) {
    const path = resolve(getSkillsDir(), skill.name, "SKILL.md");
    if (existsSync(path)) skills.push({ name: skill.name, path });
    else io.stderr(`Skill not shared: ${skill.name} was not found at ${path}. The session starts without it.`);
  }
  let primer: string;
  if (team) {
    try {
      primer = generatePrimer({
        runtime: "claudecode", teamConfig: team, mode: mode?.id, objective: parsed.objective,
        toolReference: { runtime: "claudecode", markdown: closingInstructions(deploymentId) },
        templateVars: { DEPLOY_ID: deploymentId, TEAM_NAME: team.name, TODAY: new Date().toISOString().slice(0, 10), ...(ticket ? { TICKET_ID: ticket } : {}) },
        extraInstructions: contextBlock(identity),
      });
    } catch (error) {
      io.stderr(`Team instructions not shared: the primer for ${team.name} could not be built (${short(error)}). The session starts with the basic primer.`);
      primer = plainPrimer(identity);
    }
  } else primer = plainPrimer(identity);
  const primerPath = resolve(deployDir, "primer.md");
  writeFileSync(primerPath, primer, { encoding: "utf8", mode: 0o600 });

  const sessionId = randomUUID();
  const envelope = writeClaudeEnvelope({ deployDir, plan: { skills: skills.map(skill => ({ ...skill, injectAs: "global-skill" as const })) }, hookScriptPath: deps.hookScriptPath, trackOnly: true });
  const args = ["--session-id", sessionId, "--settings", envelope.settingsPath, "--plugin-dir", envelope.pluginDir, "--append-system-prompt-file", primerPath, "--add-dir", deployDir,
    ...(parsed.model ? ["--model", parsed.model] : []), ...parsed.passthrough,
    // `--add-dir` takes several values; `--` keeps the prompt from being read as one of them.
    ...(parsed.passthrough.length === 0 && (team || parsed.objective) ? ["--", KICKOFF_PROMPT] : [])];
  const binary = deps.binary ?? env[CLAUDE_BINARY_ENV] ?? "claude";

  if (parsed.dryRun) {
    io.stdout(`Dry run: nothing was started or recorded.\nWould run in ${cwd}:\n  ${binary} ${args.join(" ")}\nPrimer: ${primerPath}`);
    return 0;
  }

  let recorded = true;
  try {
    clearPiForegroundCompletion(deployDir);
    const root = gitRoot(cwd);
    emitStartedEvent({
      deploymentId, team: teamName, mode: mode?.id, primer: `deployments/${deploymentId}/primer.md`,
      agents: mode?.agents ?? team?.agents.map(agent => agent.name) ?? [], models: { team: parsed.model ?? "claude-code-default" },
      ticketId: ticket, objective: parsed.objective, provider: "anthropic", repo: cwd, ...(root ? { repoRoot: root, worktreeRoot: root } : {}),
      runtime: "claudecode", binary: "cpa", invocationChannel: "cli", note: "cpa-run/v1 track-only",
    });
    writeFileSync(resolve(deployDir, CLAUDE_SESSION_FILE), `${sessionId}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    recorded = false;
    io.stderr(`Session not recorded: the PA registry could not be written (${short(error)}). Claude Code starts anyway; this session will not appear in cpa status.`);
  }
  io.stdout(recorded ? `Deployment: ${deploymentId}${ticket ? ` (ticket ${ticket})` : ""}` : "Deployment: not recorded");

  const childEnv: NodeJS.ProcessEnv = { ...env,
    PA_DEPLOYMENT_ID: deploymentId, PA_DEPLOYMENT_DIR: deployDir, PA_ACTIVITY_LOG: paths.activityLogPath, PA_TEAM: teamName, PA_MODE: mode?.id ?? "",
    PA_TICKET_ID: ticket ?? "", PA_PROVIDER: "anthropic", PA_MODEL: parsed.model ?? "claude-code-default",
    [PA_PI_EXECUTION_MODE_ENV]: "foreground", [PA_TRACK_ONLY_ENV]: "1", PA_CPA_SESSION_ID: sessionId, CLAUDE_CODE_TASK_LIST_ID: sessionId };
  // A parent PA session's guards do not apply to a track-only session.
  delete childEnv["PA_REPOSITORY_WRITE_GUARD"];
  delete childEnv["PA_ROGUE_ONE"];
  const result = await (deps.run ?? runInherited)(binary, args, { cwd, env: childEnv, onPid: pid => {
    if (!recorded) return;
    try { emitPidEvent({ deploymentId, team: teamName, pid }); } catch { /* the pid is optional evidence */ }
  } });

  if (!recorded) return result.exitCode;
  const pointer = resolve(deployDir, "claudecode", "transcript-path.txt");
  const transcript = existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : undefined;
  try {
    const event = finalizeTrackedSession({ deploymentId, team: teamName, deployDir, exitCode: result.exitCode, errorMessage: result.errorMessage, signal: result.signal ?? undefined });
    appendActivityEvent(createActivityEvent({ deployId: deploymentId, kind: event.event === "crashed" ? "error" : "text", source: "claudecode",
      body: event.event === "crashed" ? event.error ?? "crashed" : `Session finished: ${event.status}` }), paths.activityLogPath);
    if (event.event === "crashed") io.stderr(`Session ${deploymentId} did not finish cleanly: ${event.error}. The record is kept as crashed; no action is required.`);
    else if (event.fallback) io.stdout(`Session ${deploymentId} recorded as partial: it ended without a completion record. To set the outcome, run: cpa registry update ${deploymentId} --help`);
    else io.stdout(`Session ${deploymentId} recorded as ${event.status}.`);
  } catch (error) {
    io.stderr(`Session ${deploymentId} ended, but its final status could not be recorded (${short(error)}). The start record is kept; check it with: cpa status ${deploymentId}`);
  }
  if (transcript) io.stdout(`Transcript: ${transcript}`);
  return result.exitCode;
}
