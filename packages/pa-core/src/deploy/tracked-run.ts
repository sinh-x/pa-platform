import { TeamCompositionError } from "../primer/team-errors.js";
// Thin tracked launch (PAP-419), shared by every runtime. `cpa run` and `ppa run`
// record a session and share team instructions and skills with it. Nothing here
// decides managed admission, custody, isolation or tool permissions. A saved start is required for every tracked child.
//
// A runtime supplies only `TrackedRuntime`: how to build its command line and
// where its transcript is.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, readSync, realpathSync, lstatSync, mkdirSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { appendActivityEvent, createActivityEvent } from "../activity/index.js";
import { getDeploymentsDir, getSkillsDir } from "../paths.js";
import { CodexGuideError, appendCodexTeam, generatePrimer, renderTrackedGuide } from "../primer/index.js";
import { enforceTrackedStartup, measureTrackedStartup, type TrackedPrimerProjection, type TrackedStartupLedger } from "../primer/tracked-startup.js";
import { openTrackedSelection, selectionDiagnostic, TrackedSelectionError, type CompactSelection, type TrackedSelectionOwner } from "./tracked-selection/index.js";
import { createTrackedDelivery, type TrackedDelivery, type TrackedDeliveryOwner } from "./tracked-delivery.js";
import { sealTrackedSession, trackedRoleState, verifyTrackedCommand, type TrackedSessionSeal } from "./tracked-session.js";
import { sha, sourceReader, text } from "./tracked-selection/source.js";
import { PA_PI_EXECUTION_MODE_ENV, clearPiForegroundCompletion, queryDeploymentStatus, queryReadonlyDeploymentStatuses, readPiForegroundCompletion, reconcileTerminalRegistryEventIfAbsent } from "../registry/index.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import { holdTrackedLock, RegistryReadError } from "../registry/db.js";
import { captureTeamInstruction, safeTeamLabel, TeamInstructionError } from "../teams/team-instruction.js";
import { loadTeamConfig, TeamNotFoundError } from "../teams/index.js";
import type { DeploymentStatus, RegistryEvent, TrackedRuntimeName, TeamConfig } from "../types.js";
import { recordTrackedPiChild } from "./pi-task-current.js";
import { emitPidEvent, emitTrackedStart } from "./events.js";
import type { NativeTaskList } from "./claude-task-list.js";
import { serveTasks } from "../tracked-hooks/task-server.js";
import { serveChecks, type HeldRelease } from "../tracked-hooks/server.js";
import { bindHooks, bindingDigest, type installationOwner, type ReleaseOwner } from "../tracked-hooks/release.js";
import { bindFinalArgs, saveStart, verifyStart, startFailure, type LaunchReceipt } from "../tracked-hooks/start.js";
import { getDeployPaths } from "./paths.js";
import { ModelChoiceError, resolveTrackedModel, trackedModelConfig, trackedPairDefaults } from "./tracked-model.js";
import { bindTrackedExecutable, checkTrackedEffort, effortModel, isReasoningEffort, requestedEffortText, resolveTrackedEffort,
  TRACKED_EFFORT_HELP, trackedEffortNotStarted, type ReasoningEffort, type TrackedEffort, type TrackedEffortEvidenceReader,
  type TrackedEffortIssue, type TrackedExecutable } from "./tracked-effort.js";
import { recordBinding } from "../worktree-return/binding.js";
import type { WorktreeBinding } from "../worktree-return/state.js";
import { observeTrackedCheckout } from "./tracked-checkout.js";
import { resolveTrackedWorktree, trackedWorktreeNotStarted, trackedWorktreeTicket, type TrackedWorktree, type TrackedWorktreeDependencies } from "./tracked-worktree.js";

/** Set for a tracked session: adapters record activity and apply shared tool-call safety, not managed admission. */
export const PA_TRACK_ONLY_ENV = "PA_TRACK_ONLY";
/** Legacy registry label for pre-default sessions. */
export const UNASSIGNED_TEAM = "general";
export const TRACKED_KICKOFF_PROMPT = "Begin the work described in your system prompt.";
/** Internal: names the deployment a detached `run --headless` supervisor must run. Not an operator option. */
export const PA_HEADLESS_SUPERVISOR_ENV = "PA_RUN_HEADLESS_SUPERVISOR";
/** In the deployment folder: the headless session's output, and the launch the supervisor runs. */
export const HEADLESS_LOG_FILE = "headless.log";
const HEADLESS_LAUNCH_FILE = "headless-launch.json";
const COMPACT_LAUNCH_FILE = "compact-launch.json";

export interface TrackedRunRequest { nativeModel?: string; team?: string; mode?: string; ticket?: string; ticketWorktree?: boolean; headless?: boolean; objective?: string; model?: string; provider?: string; effort?: ReasoningEffort; dryRun: boolean; passthrough: string[] }
export interface TrackedRunIo { stdout(line: string): void; stderr(line: string): void }
export interface TrackedChildResult { exitCode: number; signal?: NodeJS.Signals | null; errorMessage?: string }
export type TrackedRunner = (binary: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv; onPid?: (pid: number) => void; onData?: (data: Buffer) => void }) => Promise<TrackedChildResult>;
/** Starts the detached supervisor for a headless session; resolves false when it could not be started. */
export type HeadlessDetacher = (opts: { deploymentId: string; cwd: string; env: NodeJS.ProcessEnv; logPath: string }) => Promise<boolean>;
export interface TrackedRunDependencies {
  /** P2 offline seam; not wired to any installed launcher or profile. */
  selectionOwner?: TrackedSelectionOwner;
  /** Internal PA inert transport; absent on all installed entry points. */
  deliveryOwner?: TrackedDeliveryOwner;
  releaseOwner?: ReleaseOwner & Partial<ReturnType<typeof installationOwner>>;
  run?: TrackedRunner; io?: TrackedRunIo; cwd?: string; env?: NodeJS.ProcessEnv; worktree?: TrackedWorktreeDependencies;
  detach?: HeadlessDetacher; runningSessions?: () => DeploymentStatus[];
}

export interface TrackedLaunch {
  readonly hooks: ReturnType<typeof bindHooks>["hooks"];
  readonly deploymentId: string;
  readonly deployDir: string;
  readonly primerPath: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly request: TrackedRunRequest;
  readonly effort?: TrackedEffort;
  /** When selected for an effort check, use this same executable for the launch. */
  readonly executable?: TrackedExecutable;
  readonly skills: ReadonlyArray<{ name: string; path: string }>;
  /** Interactive role initialization carries no assignment, even with an explicit kickoff. */
  readonly initializeOnly?: boolean;
  /** Counted and bound composition for an admitted compatible adapter only. */
  readonly compact?: { readonly selection: CompactSelection; readonly startup: TrackedStartupLedger };
  readonly inertDelivery?: true;
  /** Kickoff for team or objective launches when the adapter owns the initial prompt. */
  readonly prompt?: string;
}

export interface TrackedRuntime {
  readonly runtime: TrackedRuntimeName;
  readonly help?: string;
  validate?(request: TrackedRunRequest): { error: string; correction: string } | undefined;
  /** Real adapter opt-in and, where necessary, exact adapter-owned kickoff text. */
  readonly compactDelivery?: { prompt?(path: string, initializeOnly: boolean): string };
  /** Executable probes run only after the launch receipt has been confirmed. */
  probe?(launch: TrackedLaunch, confirm: () => void, env: NodeJS.ProcessEnv): { args: string[]; display?: { footer: boolean; statusStart: boolean } } | { error: string; correction: string };
  preflight?(request: TrackedRunRequest, effort?: { executable?: TrackedExecutable }): { error: string; correction: string } | { effortIssue: TrackedEffortIssue } | undefined;
  /** Effort checks only; no extra executable resolution on a native-default launch. */
  readonly effort?: { binary: string; evidence?: TrackedEffortEvidenceReader };
  /** Adapters with a native JSON protocol own headless argv and stream validation. */
  background?: {
    validate(binary: string, args: string[], env: NodeJS.ProcessEnv, selection?: unknown): boolean;
    events(directory: string, observe: (name: string) => void): {
      push(chunk: Buffer): void;
      finish(): "complete" | "partial" | "failed";
    };
  };
  /** Tracked adapter executable. */
  readonly cli: string;
  /** Readable runtime name for messages. */
  readonly label: string;
  /** Recorded when the request names no model. */
  readonly defaultModel: string;
  /** Recorded provider when the request names none. */
  readonly provider?: string;
  /** `--provider` is accepted only where the runtime can use it. */
  readonly acceptsProvider?: boolean;
  /** Runtime-specific help for additive features; does not change argument parsing. */
  readonly helpNotes?: readonly string[];
  /** PA tools added by this adapter, not the runtime's own tools. */
  readonly sessionHelpers?: string;
  /** File in the deployment folder that holds the runtime session id. */
  readonly sessionFileName: string;
  /** Build the command line. May write runtime files into the deployment folder.
   * For legacy adapters only, PA puts `--print` in front of these arguments; the runtime must accept it. */
  command(launch: TrackedLaunch): { binary: string; args: string[]; env?: Record<string, string> };
  /** The runtime's own task list for a launch, with the environment and directory of the session. Off: it has no task tools. */
  taskList?(session: string, env: NodeJS.ProcessEnv, cwd: string): NativeTaskList | "off";
  /** Where the runtime left the conversation record, when known after exit. */
  transcript?(launch: TrackedLaunch): string | undefined;
}

export function trackedRunHelp(runtime: TrackedRuntime): string {
  if (runtime.help) return runtime.help;
  return [
    `Usage: ${runtime.cli} run [options] [-- <${runtime.label} arguments>]`,
    "",
    `Start ${runtime.label} and record the session in the PA registry. The default is the current directory.`,
    `The session uses your own ${runtime.label} settings and permissions. PA records it`,
    "and shares the selected team instructions and skills. Check launch warnings",
    "for unavailable PA checks. Native permissions still apply.",
    ...(runtime.helpNotes ?? []),
    "",
    "Options:",
    "  --team <name>       Select a team (default: rogue-one)",
    "  --mode <id>         Team mode (default: the team's default mode)",
    "  --ticket <id>       Link the session to a ticket (required by some modes)",
    "  --ticket-worktree   Use or lease a Treehouse worktree (requires --ticket; lease stays on exit)",
    "  --headless          Start without a terminal and return at once (needs --team or --objective).",
    "                      Output goes to headless.log in the deployment folder",
    "  --objective <text>  What this session is for",
    "  --model <name>      Override this run's model (native ID or configured alias)",
    "                      Use provider/alias when more than one provider has the alias",
    ...(runtime.acceptsProvider ? ["  --provider <name>   Model provider"] : []),
    TRACKED_EFFORT_HELP,
    "  --dry-run           Show the command and write the primer; do not start, record, lease or switch",
    "",
    "Examples:",
    `  ${runtime.cli} run --ticket PAP-419 --objective "Continue the thin launch"`,
    `  ${runtime.cli} run --team builder --mode implement --ticket PAP-419`,
    `  ${runtime.cli} run --team builder --mode implement --ticket PAP-419 --ticket-worktree --headless`,
  ].join("\n");
}

function parseOptions(argv: readonly string[], runtime: Pick<TrackedRuntime, "cli" | "acceptsProvider"> & Partial<Pick<TrackedRuntime, "runtime" | "validate">>): TrackedRunRequest | { help: true } | { error: string; correction?: string; effortIssue?: TrackedEffortIssue } {
  const valueFlags = new Set(["--team", "--mode", "--ticket", "--objective", "--model", ...(runtime.acceptsProvider ? ["--provider"] : [])]);
  const request: TrackedRunRequest = { dryRun: false, passthrough: [] };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") { request.passthrough = argv.slice(index + 1); break; }
    if (arg === "--help" || arg === "-h" || arg === "help") return { help: true };
    if (runtime.runtime === "codex" && arg === "--auto") continue;
    if (arg === "--dry-run") { request.dryRun = true; continue; }
    if (arg === "--ticket-worktree") { request.ticketWorktree = true; continue; }
    if (arg === "--headless") { request.headless = true; continue; }
    const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (name === "--effort") {
      if (request.effort !== undefined) return { error: "duplicate --effort", effortIssue: "duplicate" };
      const value = inline ?? argv[++index];
      if (!value || inline === undefined && value.startsWith("-")) return { error: "--effort needs a value", effortIssue: "missing" };
      if (!isReasoningEffort(value)) return { error: "invalid --effort", effortIssue: "invalid" };
      request.effort = value;
      continue;
    }
    if (runtime.runtime === "codex") {
      if (!valueFlags.has(name)) return { error: "unsupported Codex launch option" };
      if (name === "--model" && request.model) return { error: "select the model only once" };
    }
    if (!valueFlags.has(name)) return { error: `the option ${name.slice(0, 40)} is not a ${runtime.cli} run option` };
    const value = inline ?? argv[++index];
    if (runtime.runtime === "codex" && inline === undefined && value?.startsWith("--")) return { error: `the option ${name} needs a value` };
    if (value === undefined || !value.trim()) return { error: `the option ${name} needs a value` };
    const invalidValueChar = name === "--model" ? /[^A-Za-z0-9._/:\[\]-]/ : /[^A-Za-z0-9._/:-]/;
    if (name !== "--objective" && (value.length > 128 || !/^[A-Za-z0-9]/.test(value) || invalidValueChar.test(value))) {
      return { error: `the value of ${name} must start with a letter or digit, be at most 128 characters, and use only letters, digits and . _ / : -${name === "--model" ? " [ ]" : ""}` };
    }
    request[name.slice(2) as "team" | "mode" | "ticket" | "objective" | "model" | "provider"] = value;
  }
  const issue = runtime.validate?.(request);
  if (issue) return issue;
  if (request.mode && !request.team) return { error: "--mode needs --team" };
  if (request.headless && request.passthrough.length) return { error: "--headless cannot be combined with runtime arguments after --", correction: "Remove the arguments after --, or leave out --headless" };
  if (request.headless && !request.team && !request.objective) return { error: "--headless needs --team or --objective, so the session has work to start", correction: "Add --team or --objective" };
  return request;
}

function worktreeTicketError(request: TrackedRunRequest) {
  if (request.ticketWorktree && (!request.ticket || request.ticket.length > 64 || !trackedWorktreeTicket.test(request.ticket))) {
    return { error: "--ticket-worktree needs an explicit ticket ID such as PAP-419", correction: "Add --ticket with the intended ticket ID" };
  }
}

export function parseTrackedRunArgs(...args: Parameters<typeof parseOptions>): ReturnType<typeof parseOptions> {
  const parsed = parseOptions(...args);
  return "dryRun" in parsed ? worktreeTicketError(parsed) ?? parsed : parsed;
}

/** Runs the child attached to this terminal and survives Ctrl-C to record the outcome. */
export const runTrackedChild: TrackedRunner = (binary, args, opts) => new Promise((resolveResult) => {
  let child: ReturnType<typeof spawn>;
  try { child = spawn(binary, [...args], { cwd: opts.cwd, env: opts.env, stdio: opts.onData ? ["ignore", "pipe", "ignore"] : "inherit" }); }
  catch (error) { resolveResult({ exitCode: 127, errorMessage: error instanceof Error ? error.message : String(error) }); return; }
  // The terminal delivers Ctrl-C to the whole foreground process group, so the
  // child already receives it; the wrapper must survive to record the outcome.
  const ignore = (): void => undefined;
  const terminate = (): void => { child.kill("SIGTERM"); };
  const hangUp = (): void => { child.kill("SIGHUP"); };
  process.on("SIGINT", ignore);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangUp);
  const done = (result: TrackedChildResult): void => {
    process.off("SIGINT", ignore);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangUp);
    resolveResult(result);
  };
  child.once("spawn", () => { if (child.pid !== undefined) opts.onPid?.(child.pid); });
  child.once("error", (error) => done({ exitCode: 127, errorMessage: error.message }));
  if (opts.onData) child.stdout!.on("data", opts.onData);
  child.once(opts.onData ? "close" : "exit", (code, signal) => done({ exitCode: code ?? (signal ? 1 : 0), signal }));
});

/** The runner gives up its handlers when the child ends. PA still has a last look and the outcome to save. */
function holdSignals(): Disposable {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const, ignore = (): void => undefined;
  for (const signal of signals) process.on(signal, ignore);
  return { [Symbol.dispose]() { for (const signal of signals) process.off(signal, ignore); } };
}

function codexBusyMessage(busy: string): string {
  const unreadable = busy === "unreadable";
  const inspect = /^d-[a-f0-9]{6}$/.test(busy) ? `pa status ${busy}` : "pa status --running";
  return "Codex background start blocked.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "This request did not start a background session", source: "PA registry check for this folder",
    reason: unreadable ? "PA could not read the registry" : "Another session is recorded for this work",
    correction: (unreadable ? "Check registry access with pa status --running and the PA owner" : `Inspect the original session with ${inspect}`) +
      ". Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access",
    resumeAction: "Retry only after the PA owner has reconciled existing work. PA checks the registry again",
  }, 1900);
}

function notStarted(runtime: TrackedRuntime, reason: string, correction: string, source = `${runtime.cli} run argument and team selection`, condition = "PA could not start this Codex session"): string {
  if (runtime.runtime === "codex") return "Codex session did not start.\n" + formatBoundedFiveFieldDiagnostic({
    condition, source, reason,
    correction: `${correction}. Impact: read-only. Actor: operator. Approval: none for inspection. Prerequisite: the original request`,
    resumeAction: "After correcting the cause, retry pa run codex. PA checks the launch again",
  }, 1950);
  return `Session not started: no ${runtime.label} process was started and nothing was recorded.\n` + formatBoundedFiveFieldDiagnostic({
    condition: "Session not started", source, reason,
    correction: `${correction} (impact: none; actor: requesting user; no approval to ask; prerequisite: none)`,
    resumeAction: `run ${runtime.cli} run again with the corrected options`,
  });
}

function missingSelection(runtime: TrackedRuntime, reason: string, inspection: string): string {
  return `Session not started: no ${runtime.label} process was started and nothing was recorded.\n` + formatBoundedFiveFieldDiagnostic({
    condition: "Session not started", source: `${runtime.cli} run team and mode selection`, reason,
    correction: `${inspection}. Impact: read-only. Actor: operator. Approval: none. Prerequisite: access to the PA configuration`,
    resumeAction: `After correcting the selection, retry ${runtime.cli} run. PA checks the launch again`,
  }, 1900);
}

// The contents identify a recorded claimant only. Never use this hint to
// take over a claim, infer liveness, or follow a symlink during diagnosis.
function startClaimant(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== 8 || stat.nlink !== 1) return;
    const bytes = Buffer.alloc(8);
    if (readSync(fd, bytes) !== 8) return;
    const id = bytes.toString("utf8");
    if (/^d-[0-9a-f]{6}$/.test(id)) return id;
  } catch { /* The claim may have disappeared. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

function short(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

interface Identity { deploymentId: string; team: string; mode?: string; ticket?: string; cwd: string; objective?: string }

function closingInstructions(cli: string, deploymentId: string): string {
  if (cli === "cxpa") return [
    "## Tracked Codex session",
    "Use only available tools. PA hook enforcement is unverified. No managed or protected workflow authority.",
    "Auto-review applies to the initial conversation only. Human workflow approvals remain with the operator.",
    `Inspect this deployment with pa status ${deploymentId}.`,
    `When finished, stage your actual outcome with pa registry complete ${deploymentId} --status success|partial|failed --summary "<one line>". PA checks the result at exit.`,
  ].join("\n");
  return [
    "## Recording this session",
    `PA tracks this session as deployment ${deploymentId}. Check the launch facts for PA tool protection. Your runtime's own permissions still apply.`,
    `Use \`${cli}\` in the shell for PA commands, for example \`${cli} ticket show <id>\`, \`${cli} ticket comment\`, \`${cli} status\`.`,
    "When the work is finished, write the session log (see the pa-session-log skill when it is available), then record the outcome:",
    `  ${cli} registry complete ${deploymentId} --status success|partial|failed --summary "<one line>" --log-file <session log path>`,
  ].join("\n");
}

function contextBlock(input: Identity): string {
  const objective = input.objective?.trim() || "none";
  // A fence on the label line, or inside the HTML block the tag opens, is not a fence in Markdown.
  // List items and quotes can hold a fence too, so look for one anywhere.
  const gap = /`{3}|~{3}/.test(objective) ? "\n\n" : " ";
  return `<deployment-context>\ndeployment_id: ${input.deploymentId}\nteam_name: ${input.team}\nmode: ${input.mode ?? "default"}\nticket_id: ${input.ticket ?? "none"}\ncwd: ${input.cwd}\nrepo: ${input.cwd}\nobjective:${gap}${objective}\n</deployment-context>`;
}

/** Codex wrapper before required team composition. */
function codexPrimerHeader(runtime: TrackedRuntime, input: Identity): string {
  return ["# PA Session Primer", "", `Runtime: ${runtime.runtime}`, `Team: ${input.team}`, `Mode: ${input.mode ?? "default"}`, "", `> **Ticket:** ${input.ticket ?? "none"}`, "",
    ...(input.objective ? ["## Objective", input.objective, ""] : []), contextBlock(input), "", closingInstructions(runtime.cli, input.deploymentId), ""].join("\n");
}

/** Codex requires consistent native and staged evidence. Preserve legacy precedence elsewhere. */
export function finalizeTrackedSession(input: { deploymentId: string; team: string; deployDir: string; exitCode: number; errorMessage?: string; signal?: string; cli: string; label: string; native?: "complete" | "partial" | "failed"; inert?: boolean }): RegistryEvent {
  const base = { deployment_id: input.deploymentId, team: input.team, timestamp: new Date().toISOString() };
  const clean = input.exitCode === 0 && !input.signal && !input.errorMessage;
  let staged: ReturnType<typeof readPiForegroundCompletion>;
  try {
    // A compact host can stage its result before PA checks role delivery at
    // exit. Only ordinary Pi and Claude launches retain legacy precedence.
    if ((!input.native && !input.inert) || (input.native !== "failed" && clean)) {
      staged = readPiForegroundCompletion(input.deployDir);
    }
  } catch (error) {
    if (!input.native) throw error;
    input = { ...input, native: "failed" };
  }
  let event: RegistryEvent;
  if (input.native === "failed" && clean) {
    event = { ...base, event: "completed", status: "failed", summary: "Codex reported a failure or PA could not verify the event stream.", exit_code: 1 };
  } else if (staged && staged.deploymentId === input.deploymentId &&
      (!input.native || (clean && (input.native === "complete" || staged.status === "failed")))) {
    event = { ...base, event: "completed", status: staged.status, summary: staged.summary ?? `${input.cli} session ${staged.status}`, exit_code: staged.status === "failed" ? 1 : 0,
      ...(staged.logFile ? { log_file: staged.logFile } : {}), ...(staged.rating ? { rating: staged.rating } : {}) };
  } else if (input.exitCode === 0 && !input.signal && !input.errorMessage) {
    event = { ...base, event: "completed", status: "partial", summary: `Session ended without a completion record. ${input.cli.toUpperCase()} recorded a partial outcome.`, exit_code: 0, fallback: true };
  } else {
    const cause = input.errorMessage ? short(input.errorMessage) : input.signal ? `${input.label} was stopped by ${input.signal}` : `${input.label} exited with code ${input.exitCode}`;
    event = { ...base, event: "crashed", error: cause, exit_code: input.exitCode || 1 };
  }
  return reconcileTerminalRegistryEventIfAbsent(event).event;
}

/** Apply after combining parent and launch settings, before any new owner binds. */
export function clearTrackedChannels(env: NodeJS.ProcessEnv): void {
  delete env.PA_TASK_SOCKET;
  delete env.PA_TASK_OWNER;
  delete env.PA_HOOK_GENERATION;
  delete env.PA_HOOK_SOCKET;
  delete env.PA_HOOK_OWNER;
  delete env.PA_HOOK_DUTIES;
}

export async function runTrackedSession(argv: readonly string[], runtime: TrackedRuntime, deps: TrackedRunDependencies = {}): Promise<number> {
  const io = deps.io ?? { stdout: line => process.stdout.write(`${line}\n`), stderr: line => process.stderr.write(`${line}\n`) };
  const env = { ...(deps.env ?? process.env) };
  // Nested launch preparation and probes must not inherit a caller's channel.
  clearTrackedChannels(env);
  const requestCwd = deps.cwd ?? process.cwd();
  const { cli, label } = runtime;
  const supervised = env[PA_HEADLESS_SUPERVISOR_ENV];
  const codex = runtime.runtime === "codex";
  if (codex && supervised !== undefined && !runtime.background) {
    io.stderr(notStarted(runtime, "Codex background execution is unavailable", "Check the parent launch settings"));
    return 1;
  }
  if (supervised !== undefined && deps.deliveryOwner) {
    return superviseCompact(supervised, runtime, io, env, deps.deliveryOwner, deps.worktree);
  }
  if (supervised !== undefined) return superviseHeadless(supervised, runtime, io, env, deps.run ?? runTrackedChild, deps.releaseOwner, deps.worktree);
  const parsed = parseOptions(argv, runtime);
  if ("help" in parsed) { io.stdout(trackedRunHelp(runtime)); return 0; }
  const denyEffort = (issue: TrackedEffortIssue, level?: ReasoningEffort): number => {
    io.stderr(trackedEffortNotStarted(runtime.runtime, issue, level));
    return 1;
  };
  if ("error" in parsed) {
    if (parsed.effortIssue) return denyEffort(parsed.effortIssue);
    io.stderr(notStarted(runtime, parsed.error, parsed.correction ?? (codex ? "Review pa run codex --help" : `run ${cli} run --help to see the options`)));
    return 1;
  }

  const denySelection = (error: unknown): number => {
    const reasons = {
      invalid: "The startup declarations are invalid", missing: "Required startup material is missing",
      drift: "Selected startup material no longer matches its verified source", conflict: "Selected startup duties conflict",
      route: "The selected mode does not support this launch route", owner: "PA could not verify admission for this configuration and route",
      ticket: "The selected mode needs a ticket", work: "This background route requires an original objective",
      delivery: "PA could not verify a compatible startup and reference delivery path", budget: "Required startup material exceeds 32,768 UTF-8 bytes",
      "override-policy": "PA refused a startup change and could not verify that required tool protection was available for the previous selection",
    };
    const issue = selectionDiagnostic(error);
    const reason = (issue && reasons[issue.cause]) ?? "PA could not verify the complete startup selection";
    const measured = issue?.cause === "budget" && Number.isSafeInteger(issue.bytes) ? ` (${issue.bytes} bytes measured)` : "";
    io.stderr("Tracked session not started.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "The runtime did not start. Any prepared checkout or private files are retained",
      source: "PA startup selection check", reason: reason + measured,
      correction: "Ask the configuration and launch owners to inspect the selected mode and startup material. Impact: none. Actor: operator. Approval: none to ask. Prerequisite: retain the original request and any prepared checkout",
      resumeAction: "Retry the original request only after the owners correct the cause and reconcile retained work. PA checks admission again",
    }, 1900));
    return 1;
  };
  const selectedTeam = parsed.team ?? "rogue-one";
  const deliveryOwner = parsed.dryRun ? undefined : deps.deliveryOwner;
  const selectionOwner = parsed.dryRun ? undefined : deliveryOwner?.selection ?? deps.selectionOwner;
  if (deliveryOwner && (!runtime.compactDelivery || !deliveryOwner.selection || typeof deliveryOwner.run !== "function" ||
      deps.selectionOwner || deps.run || deps.detach || Object.is(deliveryOwner.run, runTrackedChild) ||
      (parsed.headless && (deliveryOwner.handoff
        ? typeof deliveryOwner.restore !== "function" || Object.is(deliveryOwner.handoff, detachHeadlessSupervisor) || !!deliveryOwner.detach
        : typeof deliveryOwner.detach !== "function" || Object.is(deliveryOwner.detach, detachHeadlessSupervisor))))) {
    return denySelection(new TrackedSelectionError("delivery"));
  }
  let team: TeamConfig;
  let selection: ReturnType<typeof openTrackedSelection> | undefined;
  try {
    // Preview intentionally stays on the installed compatibility layout.
    if (selectionOwner) selection = openTrackedSelection(selectionOwner);
    team = selection ? selection.teamConfig(selectedTeam) : loadTeamConfig(selectedTeam, undefined, "tracked");
    if (team.name !== selectedTeam) throw new Error("Team identity mismatch");
  } catch (error) {
    if (selectionOwner) return denySelection(error);
    if (error instanceof TeamInstructionError) { io.stderr(error.diagnostic()); return 1; }
    if (!codex && parsed.team && error instanceof TeamNotFoundError) {
      const name = safeTeamLabel(parsed.team);
      io.stderr(missingSelection(runtime, `The team ${name ?? "you selected"} is not in the PA configuration`, `Run ${cli} teams to list the teams`));
      return 1;
    }
    io.stderr(notStarted(runtime, parsed.team ? "PA could not load the selected team" : "PA could not load the default team rogue-one",
      "Check the team name and configuration"));
    return 1;
  }
  const teamName = team.name;
  const modeId = parsed.mode ?? team.default_mode;
  const matches = modeId ? team.deploy_modes?.filter(entry => entry.id === modeId) ?? [] : [];
  if (matches.length > 1) {
    io.stderr(notStarted(runtime, "the selected mode is defined more than once",
      "Ask the team configuration owner to check the duplicate definitions and confirm the intended mode before retrying"));
    return 1;
  }
  const mode = matches[0];
  if (!mode && (modeId || teamName === "rogue-one")) {
    if (!codex && !selectionOwner && parsed.mode) {
      const name = safeTeamLabel(teamName);
      const requested = safeTeamLabel(parsed.mode);
      io.stderr(missingSelection(runtime, `The team ${name ?? "you selected"} has no mode${requested ? " " + requested : " matching that selection"}`,
        name ? `Run ${cli} deploy ${name} --list-modes to list its modes` : "Ask the configuration owner to check the team's available modes"));
      return 1;
    }
    io.stderr(notStarted(runtime, "the selected mode is unavailable", "Check the team configuration and default mode"));
    return 1;
  }
  if (codex && (mode?.session_kind === "managed" || mode?.document_profile || mode?.capability_policy)) {
    io.stderr(notStarted(runtime, "the selected mode requires managed capabilities unavailable on Codex", "Check the team's supported launch routes"));
    return 1;
  }
  if (codex && mode?.requires?.length) {
    io.stderr(notStarted(runtime, "PA cannot verify the runtime capabilities required by this mode on Codex",
      "Check which runtime supports the selected mode with the team owner"));
    return 1;
  }
  const ticket = parsed.ticket ?? (env["PA_TICKET_ID"] || undefined);
  if (mode?.require_ticket === true && !ticket?.trim()) {
    io.stderr(notStarted(runtime, `mode ${mode.id} needs a ticket`, "Add --ticket <ID> for the intended ticket"));
    return 1;
  }
  let intent: ReturnType<typeof resolveTrackedModel>;
  let defaults: ReturnType<typeof trackedPairDefaults>;
  try {
    const config = trackedModelConfig();
    intent = resolveTrackedModel(runtime.runtime, parsed, team, mode, config);
    defaults = trackedPairDefaults(config, runtime.runtime);
    if (defaults.required && !intent.model && !effortModel(runtime.runtime, parsed.passthrough, intent).model) {
      throw new ModelChoiceError("the tracked launch requires a model, but none was selected",
        `Set defaults.${runtime.runtime}_model in config.yaml or select a model with --model`);
    }
  } catch (error) {
    const issue = error instanceof ModelChoiceError ? error : new ModelChoiceError("the model preference could not be read", "Check the selected PA configuration");
    io.stderr(notStarted(runtime, issue.message, issue.correction, `${cli} run model selection`));
    return 1;
  }
  const effortSelection = resolveTrackedEffort(runtime.runtime, parsed, intent, team, mode, defaults);
  if ("issue" in effortSelection) return denyEffort(effortSelection.issue);
  const effort = effortSelection.effort;
  let compactPlan: ReturnType<NonNullable<typeof selection>["resolve"]> | undefined;
  if (selection) {
    if (!mode || (!deliveryOwner && (runtime.compactDelivery || runtime.probe || !deps.run || deps.run === runTrackedChild ||
        (parsed.headless && (!deps.detach || deps.detach === detachHeadlessSupervisor))))) {
      return denySelection(new TrackedSelectionError("delivery"));
    }
    try {
      const selectedModel = effortModel(runtime.runtime, parsed.passthrough, intent);
      compactPlan = selection.resolve(team, mode, {
        host: runtime.runtime, launch: parsed.headless ? "headless" : "interactive", team: teamName, mode: mode.id,
        explicitTeam: parsed.team !== undefined, explicitMode: parsed.mode !== undefined, hasObjective: !!parsed.objective,
        nativeArguments: parsed.passthrough.length > 0 || !!parsed.nativeModel, ticket, ticketSource: parsed.ticket ? "explicit" : ticket ? "inherited" : "none",
        ticketWorktree: !!parsed.ticketWorktree,
        model: { value: selectedModel.model ?? intent.model, provider: selectedModel.provider ?? intent.provider, origin: intent.source },
        ...(effort ? { effort: { level: effort.level, origin: effort.source } } : {}),
      });
    } catch (error) { return denySelection(error); }
  }
  let executable: TrackedExecutable | undefined;
  if (effort) {
    const issue = worktreeTicketError(parsed);
    if (issue) { io.stderr(notStarted(runtime, issue.error, issue.correction)); return 1; }
    let refusal: TrackedEffortIssue | undefined;
    try {
      if (runtime.effort && (!deliveryOwner || isAbsolute(runtime.effort.binary))) {
        executable = bindTrackedExecutable(runtime.effort.binary, requestCwd, env, !!parsed.ticketWorktree);
      }
      if (deliveryOwner && !executable) return denyEffort("executable", effort.level);
      refusal = checkTrackedEffort(runtime.runtime, executable, { cwd: requestCwd, env, headless: !!parsed.headless,
        ticketWorktree: !!parsed.ticketWorktree, model: effortModel(runtime.runtime, parsed.passthrough, intent), effort,
        nativeArgs: parsed.passthrough }, !!intent.model, deliveryOwner ? undefined : runtime.effort?.evidence);
    } catch { return denyEffort("evidence", effort.level); }
    if (refusal) return denyEffort(refusal, effort.level);
  }
  if (deliveryOwner) {
    try {
      const capabilities = deliveryOwner.capabilities({ request: { ...parsed, passthrough: [...parsed.passthrough], model: intent.model, provider: intent.provider }, effort, executable });
      const idleRole = compactPlan?.idleRole;
      // Pi and Claude always carry the role through the system-prompt file slot.
      const passive = !codex || idleRole === "passive";
      // Explicit Codex launches use the kickoff transport even when idleRole
      // is absent. An idle passive capability cannot certify that turn.
      if (!capabilities?.references || (passive && !capabilities.passiveRole) ||
          (!passive && !capabilities.initializationTurn) ||
          (idleRole === "initialization-turn" && capabilities.passiveRole) ||
          (codex && (!capabilities.codex?.autoReview || !(parsed.headless ? capabilities.codex.json : capabilities.codex.dedicatedProcess) ||
            (effort && !capabilities.codex.config)))) throw new TrackedSelectionError("delivery");
    } catch (error) { return denySelection(error); }
  }
  if (!parsed.dryRun && !deliveryOwner && runtime.preflight) {
    const preflight = () => runtime.preflight!(parsed, effort ? { executable } : undefined);
    let unavailable: ReturnType<typeof preflight>;
    if (effort) {
      try { unavailable = preflight(); }
      catch { return denyEffort("evidence", effort.level); }
    } else unavailable = preflight();
    if (unavailable) {
      if ("effortIssue" in unavailable) return denyEffort(unavailable.effortIssue, effort?.level);
      io.stderr(notStarted(runtime, unavailable.error, unavailable.correction, "Native Codex compatibility check"));
      return 1;
    }
  }
  const ticketIssue = worktreeTicketError(parsed);
  if (ticketIssue) {
    io.stderr(notStarted(runtime, ticketIssue.error, ticketIssue.correction));
    return 1;
  }
  let teamInstruction;
  try {
    teamInstruction = compactPlan ? (team.instruction ? { path: team.instruction, body: compactPlan.role(team.instruction) } : undefined) : captureTeamInstruction(team);
  } catch (error) {
    if (compactPlan) return denySelection(error);
    if (!(error instanceof TeamInstructionError)) throw error;
    io.stderr(error.diagnostic());
    return 1;
  }

  const deploymentId = `d-${randomBytes(3).toString("hex")}`;
  // All tracked adapters share the same short-lived claim. Release on
  // every return, including failed worktree selection and primer generation.
  let claim: ReturnType<typeof holdTrackedLock> | undefined;
  using startClaim = { [Symbol.dispose]() { claim?.[Symbol.dispose](); } };
  const blockedAfterGrant = (reason: string): false => {
    io.stderr("Session not started: no runtime process or deployment record was created.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "The background session did not start. Treehouse granted a new ticket lease. PA did not release it and a lease may remain",
      source: "PA background start check", reason,
      correction: "Ask the PA and repository owners to check the start claim and lease. Impact: none. Actor: operator. Approval: none to ask. Prerequisite: Preserve the lease and original request",
      resumeAction: "Retry only after the owners reconcile the start and confirm it is safe. PA checks admission and worktree selection again",
    }, 1900));
    return false;
  };
  const claimTarget = (cwd: string, acquired = false): boolean => {
    if (!parsed.headless || parsed.dryRun) return true;
    try {
      mkdirSync(getDeploymentsDir(), { recursive: true });
      const key = createHash("sha256").update(JSON.stringify([realpathSync(cwd), teamName, mode?.id])).digest("hex");
      const path = resolve(getDeploymentsDir(), ".start-" + key);
      claim = holdTrackedLock(path + ".sqlite", "start");
      // Preserve legacy reservations. A missing claimant is not proof
      // that an older launcher has stopped.
      let legacy = true;
      try { lstatSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        legacy = false;
      }
      if (legacy) {
        const owner = startClaimant(path);
        const reason = `An existing start claim${owner ? " for " + owner : ""} may still be active`;
        if (acquired) return blockedAfterGrant(reason);
        io.stderr(label + " background start blocked.\n" + formatBoundedFiveFieldDiagnostic({
          condition: "This request did not start a background session", source: "PA background start check", reason,
          correction: `Inspect ${owner ? "pa status " + owner : "the deployment registry"} and the retained claim with the PA owner. Impact: read-only. Actor: operator. Approval: none. Prerequisite: deployment access`,
          resumeAction: "Wait for the owner to reconcile the original start before retrying. PA checks the claim again",
        }, 1900));
        return false;
      }
    } catch {
      if (acquired) return blockedAfterGrant("PA could not reserve this folder");
      io.stderr(notStarted(runtime, "PA could not reserve this folder", "Inspect pa status --running with the PA owner"));
      return false;
    }
    const busy = findSameWorkSession(deps.runningSessions ?? (() => queryReadonlyDeploymentStatuses(true)), { cwd, team: teamName, mode: mode?.id, caller: env["PA_DEPLOYMENT_ID"], conservative: !!codex });
    if (busy) {
      if (acquired) return blockedAfterGrant(busy === "unreadable" ? "PA could not read the registry"
        : `Another session${/^d-[0-9a-f]{6}$/.test(busy) ? " (" + busy + ")" : ""} is recorded for this work`);
      if (codex) { io.stderr(codexBusyMessage(busy)); return false; }
      io.stderr(notStarted(runtime, busy === "unreadable" ? "the PA registry could not be read to check for another session in this folder"
        : `deployment ${busy} (${teamName}${mode ? `/${mode.id}` : ""}) is still running in ${cwd}`,
        busy === "unreadable" ? `check the registry with ${cli} status` : `wait for ${busy} to finish (check with ${cli} status ${busy})`, `${cli} run --headless check for a running session`));
      return false;
    }
    return true;
  };
  let lease: WorktreeBinding | undefined;
  let worktree: TrackedWorktree | undefined;
  if (parsed.ticketWorktree) {
    const blocked = new Error("Worktree start blocked");
    try {
      worktree = resolveTrackedWorktree({ cwd: requestCwd, ticket: parsed.ticket!, dryRun: parsed.dryRun, env,
        onLease: value => { lease = value; },
        beforeSwitch: (cwd, kind) => { if (!claimTarget(cwd, kind === "acquired")) throw blocked; } }, deps.worktree);
    } catch (error) {
      if (error !== blocked) io.stderr(trackedWorktreeNotStarted(error));
      return 1;
    }
    if (worktree.kind === "would-acquire") io.stdout("Worktree: would ask Treehouse for a worktree. This preview requested none. The primary repository stands in for the unassigned path.");
    else {
      io.stdout(`Worktree: ${worktree.cwd} (branch ${worktree.branch}, ${parsed.dryRun ? "would reuse; no branch switched" : worktree.kind})`);
      if (worktree.warning) io.stderr(teamInstruction
        ? `${worktree.warning} The selected branch is ${worktree.branch}. Check it before editing.`
        : `${worktree.warning} The session still starts on ${worktree.branch}. Check the branch before editing.`);
    }
  }
  const selected = worktree?.kind === "would-acquire" ? undefined : worktree;
  const cwd = selected?.cwd ?? worktree?.repoRoot ?? requestCwd;
  if (!parsed.ticketWorktree && !claimTarget(cwd)) return 1;
  const paths = getDeployPaths(deploymentId);
  const deployDir = paths.deployDir;
  function reserveDeployment() {
    try {
      // Never reuse or change the permissions of another session's directory.
      mkdirSync(getDeploymentsDir(), { recursive: true });
      mkdirSync(deployDir, { mode: 0o700 });
      return true;
    } catch { io.stderr(startFailure(deploymentId, "reservation")); return false; }
  }
  if (!compactPlan && !reserveDeployment()) return 1;
  const identity: Identity = { deploymentId, team: teamName, mode: mode?.id, ticket, cwd, objective: parsed.objective };

  // Optional skills may be absent even when a required team file blocks launch.
  const skills: Array<{ name: string; path: string }> = [];
  for (const [index, skill] of (compactPlan ? [] : mode?.skills ?? []).entries()) {
    const path = resolve(getSkillsDir(), skill.name, "SKILL.md");
    if (existsSync(path)) skills.push({ name: skill.name, path });
    else if (codex || teamInstruction) {
      const label = /^[a-z][a-z0-9-]{0,63}$/.test(skill.name) && !skill.name.startsWith("sk-")
        ? skill.name : `#${index + 1}`;
      io.stderr(`Skill ${label} is unavailable. The primer omits it. Check the selected mode's skill list.`);
    } else io.stderr(`Skill not shared: ${skill.name} was not found at ${path}. The session starts without it.`);
  }
  const blockedPrimer = (stage: "composition" | "save", error?: unknown): number => {
    io.stderr((parsed.dryRun ? "The tracked preview failed." : "The tracked session did not start.") + "\n" + formatBoundedFiveFieldDiagnostic({
      condition: "PA stopped before dispatch. The deployment directory and any checkout changes may remain",
      source: "Required team instruction and primer " + stage,
      reason: stage === "save" ? "PA could not save the complete primer" : TeamCompositionError.reason(error),
      correction: "Ask the configuration and checkout owners to inspect the original selection and reconcile retained work. Impact: none. Actor: operator. Approval: none to ask. Prerequisite: preserve the directory and checkout",
      resumeAction: "After the owners reconcile prior effects and correct the problem, retry the original request. PA checks admission again",
    }, 1900));
    return 1;
  };
  const release = bindHooks(runtime.runtime, !!parsed.headless, env, parsed.dryRun, deps.releaseOwner);
  using retention = { [Symbol.dispose]() { release.lease?.dispose(); } };
  const { hooks } = release;
  // An inert delivery starts no task list, so it must not claim the news that would refresh one.
  if (deliveryOwner && hooks.selected.delete("claudecode.accepted-task-events")) Object.assign(hooks, hooks.disposition());
  let compactSelection: CompactSelection | undefined;
  let trackedProjection: TrackedPrimerProjection | undefined;
  const templateVars = { DEPLOY_ID: deploymentId, TEAM_NAME: team.name, TODAY: new Date().toISOString().slice(0, 10),
    ...(ticket || codex ? { TICKET_ID: ticket ?? "" } : {}) };
  if (compactPlan) {
    try {
      const host = runtime.runtime;
      compactSelection = compactPlan.bind(release, raw => renderTrackedGuide(raw, host, templateVars));
      trackedProjection = { root: compactPlan.root, role: compactPlan.role, opening: compactPlan.opening, inline: compactSelection.inline, index: compactSelection.record.index };
    } catch (error) { return denySelection(error); }
  }
  const helpers = runtime.runtime === "pi" && !hooks.selected.has("pi.utilities")
    ? "omitted: Todo, Question, pa_bulletin, pa_registry, pa_status, pa_ticket" : runtime.sessionHelpers;
  let primer: string;
  if (codex) {
    try {
      primer = codexPrimerHeader(runtime, identity);
      primer = appendCodexTeam(primer + "\n", team, mode, templateVars, cwd, teamInstruction, trackedProjection);
      primer += `\nModel selection: ${intent.model ?? "native default"} (${intent.source}). Ticket source: ${parsed.ticket ? "explicit" : ticket ? "inherited" : "none"}.\n`;
    } catch (error) {
      if (compactPlan) return denySelection(error);
      if (teamInstruction) return blockedPrimer("composition", error);
      const reason = error instanceof CodexGuideError ? error.message : "PA could not load the requested team instructions";
      io.stderr(notStarted(runtime, reason, "Check the team objective, role files, repository selection and configured guides"));
      return 1;
    }
  } else {
    try {
      primer = generatePrimer({
        runtime: runtime.runtime, tracked: true, teamConfig: team, teamInstruction, trackedProjection, mode: mode?.id, objective: parsed.objective,
        toolReference: { runtime: runtime.runtime, markdown: closingInstructions(cli, deploymentId) },
        templateVars,
        literalContext: contextBlock(identity),
      });
    } catch (error) {
      if (compactPlan) return denySelection(error);
      return blockedPrimer("composition", error);
    }
  }
  const checkout = observeTrackedCheckout(cwd, env);
  primer += ["", "## Launch facts", "Observed at launch (information only).",
    deliveryOwner ? "Launch: inert tracked delivery. No live runtime, native protection or new permission is verified." :
    codex ? "Launch: tracked Codex. No managed admission, writer lease, custody or isolation." : `Launch: tracked run (${cli} run). No managed admission, writer lease, custody or isolation. ${hooks.selected.has(`${runtime.runtime}.tool-check`) ? "PA requested checks on tool commands and file paths." : "PA tool protection is unavailable."} Runtime permissions still apply. No native Manager, phase, document or checkout owners.`,
    `Working directory: ${cwd}`, `Checkout kind: ${checkout.kind}`, `Primary repository root: ${worktree?.repoRoot ?? checkout.primaryRoot ?? "unknown"}`,
    `Branch: ${checkout.branch ?? selected?.branch ?? "unknown"}`, `Ticket: ${ticket ?? "none"}`,
    `Ticket worktree: ${!worktree ? "not requested" : worktree.kind === "would-acquire" ? "would acquire" : parsed.dryRun ? "would reuse" : worktree.kind}${selected?.warning ? `. ${selected.warning}` : ""}`,
    `PA helpers: ${helpers ?? "no in-session PA tools"}`,
    codex ? "CLI: pa status and pa ticket show. Team selection grants no additional permissions." : `CLI: ${cli} (ticket show, ticket update, ticket comment, ticket attach; bulletin list; registry list, registry complete; delegate).`, ""].join("\n");
  if (effort) primer += `\n${requestedEffortText(effort)}\n`;
  const primerPath = resolve(deployDir, "primer.md");
  const initializeOnly = teamName === "rogue-one" && !parsed.objective && !parsed.headless;
  const kickoff = (codex || parsed.passthrough.length === 0) && !!(parsed.team || parsed.objective);
  const prompt = deliveryOwner && runtime.compactDelivery?.prompt
    ? (compactPlan?.idleRole === "passive" ? undefined : runtime.compactDelivery.prompt(primerPath, initializeOnly))
    : compactPlan?.idleRole === "initialization-turn"
    ? `Read the private PA primer at ${JSON.stringify(primerPath)}. Apply only its role and mandatory policies, then wait for the user's first request.`
    : kickoff ? initializeOnly ? "Apply the Rogue-One role and wait for the user's first request." : TRACKED_KICKOFF_PROMPT : undefined;
  let compact: TrackedLaunch["compact"];
  if (compactSelection) {
    // Only the first operator field is exempt. The context copy remains charged.
    const payload = codex ? parsed.objective : parsed.objective?.trim();
    const heading = codex ? "\n## Objective\n" : "\n## Additional Instructions\n\n";
    const start = primer.indexOf(heading);
    const startup = measureTrackedStartup([{ id: "primer", text: primer }, ...(prompt ? [{ id: "initial-turn", text: prompt }] : [])],
      payload, 0, start < 0 ? -1 : start + heading.length);
    try { enforceTrackedStartup(startup); }
    catch (error) { return denySelection(error); }
    // A budget pass cannot qualify new cycle framing. Until a paired verifier
    // certifies the compact path, only the unchanged compatibility path owns it.
    if (compactSelection.record.gate.startsWith("cycle-")) return denySelection(new TrackedSelectionError("delivery"));
    if (deliveryOwner && runtime.runtime === "pi") {
      try { for (const skill of compactSelection.record.index.skills) skills.push({ name: skill.name, path: compactSelection.skillPath(skill.name) }); }
      catch (error) { return denySelection(error); }
    }
    compact = Object.freeze({ selection: compactSelection, startup });
    if (!reserveDeployment()) return 1;
  }
  try {
    writeFileSync(primerPath, primer, { encoding: "utf8", mode: 0o600 });
    if (!readFileSync(primerPath).equals(Buffer.from(primer, "utf8"))) return blockedPrimer("save");
  } catch {
    return blockedPrimer("save");
  }

  const sessionId = randomUUID();
  const launch: TrackedLaunch = {
    hooks, initializeOnly, deploymentId, deployDir, primerPath, sessionId, cwd, skills,
    request: { ...parsed, model: intent.model, provider: intent.provider },
    ...(effort ? { effort, executable } : {}),
    ...(compact ? { compact } : {}), ...(deliveryOwner ? { inertDelivery: true as const } : {}), ...(prompt ? { prompt } : {}) };
  let built;
  try {
    if (deliveryOwner) {
      if (!compact) throw new TrackedSelectionError("delivery");
      compact.selection.verify();
    }
    built = runtime.command(launch);
    if (codex && !parsed.dryRun) writeFileSync(resolve(deployDir, "codex-outcome"), sessionId, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (deliveryOwner && selectionDiagnostic(error)) return denySelection(error);
    io.stderr(startFailure(deploymentId, "preparation")); return 1;
  }
  const command = parsed.headless && !runtime.background ? { ...built, args: ["--print", ...built.args] } : built;

  if (codex && parsed.dryRun) {
    io.stdout(`Codex Auto-review (initial conversation, workspace-write). Model: ${intent.model ?? "native default"} (${intent.source}).`);
    io.stdout("Runtime readiness and hook trust have not been checked.");
  }
  if (parsed.dryRun) {
    const effortNote = effort ? `${requestedEffortText(effort)}\n` : "";
    const summary = parsed.ticketWorktree
      ? "No session started or was registered. PA saved the preview primer."
      : "nothing was started or recorded.";
    io.stdout(`Dry run: ${summary}\n${effortNote}Would run in ${cwd}:\n  ${codex ? "codex" : command.binary} ${codex ? command.args.map(a => a.includes(" ") ? JSON.stringify(a) : a).join(" ") : command.args.join(" ")}\nPrimer: ${primerPath}`);
    return 0;
  }

  if (selected) {
    try {
      if (!lease) throw new Error();
      recordBinding(lease, selected.kind === "reused" ? "reuse" : "start", env, deps.worktree);
    } catch {
      lease = undefined;
      io.stderr("Launch continues, but PA could not verify the saved lease binding. The repository operator should check the ticket and lease before relying on return preview.");
    }
  }
  const modelLabel = intent.model ?? (intent.nativeSelector ? "native-selected" : runtime.defaultModel);
  const provider = intent.provider ?? runtime.provider;
  const startedAt = new Date().toISOString();
  let launcher: ReturnType<typeof holdTrackedLock> | undefined;
  using ownership = { [Symbol.dispose]() { launcher?.[Symbol.dispose](); } };
  const recorded = true;
  const root = selected?.repoRoot ?? checkout.checkoutRoot;
  const buildChildEnv = () => {
    const childEnv: NodeJS.ProcessEnv = { ...env,
      PA_DEPLOYMENT_ID: deploymentId, PA_DEPLOYMENT_DIR: deployDir, PA_ACTIVITY_LOG: paths.activityLogPath, PA_TEAM: teamName, PA_MODE: mode?.id ?? "",
      PA_TICKET_ID: ticket ?? "", PA_PROVIDER: provider ?? "", PA_MODEL: modelLabel,
      [PA_PI_EXECUTION_MODE_ENV]: "foreground", [PA_TRACK_ONLY_ENV]: "1", ...command.env,
      PA_CONTEXT_STARTED_AT: startedAt, PA_REPO: cwd, PA_REPO_ROOT: root ?? "", PA_WORKTREE_ROOT: selected?.cwd ?? root ?? "", PA_REPO_KEY: "" };
    if (!codex) {
      delete childEnv["PA_REPOSITORY_WRITE_GUARD"];
      delete childEnv["PA_ROGUE_ONE"];
    }
    if (runtime.runtime === "pi") {
      if (!hooks.selected.has("pi.utilities")) childEnv.PA_RUN_UTILITIES = "0";
      if (!hooks.selected.has("pi.context-view")) childEnv.PA_RUN_CONTEXT = "0";
    }
    return childEnv;
  };
  const session: SupervisedSession = { lease, duties: [...hooks.selected.keys()], release: release.binding && bindingDigest(release.binding), deploymentId, team: teamName, deployDir, cwd, binary: command.binary, args: command.args, recorded,
    generation: sessionId, ticket, startedAt, runtimeName: runtime.runtime, identityFile: codex ? "codex-generation" : runtime.sessionFileName,
    ...(compact ? { compactBinding: { selection: compact.selection.record, startup: compact.startup } } : {}) };
  if (parsed.headless && codex) {
    session.version = 2;
    session.runtime = "codex";
    session.mode = mode?.id;
    session.branch = selected?.branch;
    // This tuple is independent of argv and covered by the existing handoff digest.
    session.selection = { model: intent.model ?? null, effort: effort?.level ?? null, executableStamp: executable?.stamp ?? null };
  }
  let delivery: TrackedDelivery | undefined;
  try {
    if (deliveryOwner && compact) {
      const child = buildChildEnv();
      const operations = deliveryOwner.operations;
      session.operationAuthority = operations ? operations.authorityPin() : null;
      session.lifecycle = sealTrackedSession(deployDir, session.binary, child, sha(primer));
      delivery = compactDelivery(session, compact.selection, child, operations);
    }
    // A denied call revokes outcome evidence, never the launch identity.
    writeFileSync(resolve(deployDir, session.identityFile), codex ? sessionId : sessionId + "\n", { flag: "wx", mode: 0o600 });
    if (!readFileSync(primerPath).equals(Buffer.from(primer))) throw Error();
  } catch { io.stderr(startFailure(deploymentId, "preparation")); return 1; }
  try {
    if (codex) launcher = holdTrackedLock(resolve(deployDir, "codex-owner.sqlite"), "launch",
      JSON.stringify([deploymentId, startedAt]));
    clearPiForegroundCompletion(deployDir);
    saveStart(session, () => emitTrackedStart({
      deploymentId, startedAt, team: teamName, mode: mode?.id, primer: `deployments/${deploymentId}/primer.md`,
      agents: mode?.agents ?? team.agents.map(agent => agent.name), models: { team: modelLabel },
      ticketId: ticket, objective: parsed.objective, provider, repo: cwd, ...(root ? { repoRoot: root, worktreeRoot: selected?.cwd ?? root } : {}),
      runtime: runtime.runtime, binary: cli, invocationChannel: "cli", note: `${cli}-run/v1 track-only`,
    }));
  } catch {
    // A lost reply and an aborted transaction are indistinguishable here.
    // Never replay the write or dispatch without checking the original receipt.
    if (codex && !launcher) { io.stderr(startFailure(deploymentId, "unconfirmed")); return 1; }
  }
  try { verifyStart(session); }
  catch { io.stderr(startFailure(deploymentId, "unconfirmed")); return 1; }
  if (runtime.probe && !delivery) {
    let result: ReturnType<NonNullable<TrackedRuntime["probe"]>>;
    try {
      result = runtime.probe(launch, () => verifyStart(session), { ...env });
      if ("args" in result) {
        Object.assign(hooks, hooks.disposition(result.display));
        bindFinalArgs(session, result.args, [...hooks.selected.keys()]);
      }
    } catch {
      result = { error: "PA could not confirm the final launch arguments", correction: "Ask the PA launch owner to inspect the saved attempt" };
    }
    if ("error" in result) {
      try {
        const event = finalizeTrackedSession({ deploymentId, team: teamName, deployDir, exitCode: 0, native: "failed", cli, label });
        if (event.event !== "completed" || event.status !== "failed") throw Error();
      } catch { io.stderr(startFailure(deploymentId, "unconfirmed")); return 1; }
      io.stderr(notStarted(runtime, result.error, result.correction, "Native Codex compatibility check",
        `PA recorded ${deploymentId} as failed. Any selected checkout was retained`));
      return 1;
    }
  }
  if (delivery) {
    io.stdout(`Prepared inert ${runtime.label} delivery. No native runtime or protection is verified.`);
  } else if (codex) {
    io.stdout(`Codex Auto-review (initial conversation, workspace-write). Model: ${intent.model ?? "native default"} (${intent.source}).`);
    const trust = "PA hook protection is unverified. Check /hooks in Codex. Protected workflows are unavailable. When active, PA hooks block tools if they cannot verify the original conversation, even without the tool check. Start a fresh launch for a new conversation.";
    io.stderr((hooks.warning ?? "Codex can continue with native permissions.") + " " + trust);
  }
  if (!codex && hooks.warning) io.stderr(hooks.warning);
  if (compactSelection) {
    const rows = compactSelection.record.dispositions;
    const refused = rows.some(item => item.reason === "override-denied");
    const omitted = rows.some(item => !["disabled", "replaced", "not-applicable", "override-denied", "layer-not-applied"].includes(item.reason));
    if (refused || omitted) io.stderr([
      refused ? "PA refused a startup change and kept the previous selection." : "",
      omitted ? "PA omitted unavailable optional startup resources." : "",
      "The launch can continue. If you need a change or an omitted resource, ask the configuration owner to check the selected mode and its startup resources before a new launch.",
    ].filter(Boolean).join(" "));
  }
  io.stdout(`Deployment: ${deploymentId}${ticket ? ` (ticket ${ticket})` : ""}`);
  if (effort) io.stdout(requestedEffortText(effort));

  const childEnv = buildChildEnv();
  if (parsed.headless && delivery && deliveryOwner) {
    const transport = delivery;
    return await startHeadless(session, runtime, io, childEnv, async (options, markHandoff, markConfirmed) => {
      verifyCompact(session, compact!.selection, options.env);
      if (deliveryOwner.handoff) {
        if (deliveryOwner.retain) {
          deliveryOwner.retain(deploymentId, compact!.selection);
          verifyCompact(session, compact!.selection, options.env);
        }
        markHandoff();
        if (!(await deliveryOwner.handoff(options))) throw new TrackedSelectionError("delivery");
        return true;
      }
      verifyStart(session, true);
      claimCompactDispatch(session);
      markHandoff();
      try {
        const started = await deliveryOwner.detach!({ ...transport, ...options,
          confirmRole() { transport.confirmRole(); markConfirmed(); },
          binary: command.binary, args: Object.freeze([...command.args]) });
        if (started && transport.roleReady()) return true;
      } catch { /* A direct owner cannot retain access after its start fails. */ }
      transport.failRole();
      throw new TrackedSelectionError("delivery");
    }, transport.failRole, deliveryOwner.handoff ? "offered" : true);
  }
  if (parsed.headless) {
    const owner = deps.releaseOwner;
    if (release.binding) {
      try {
        if (!owner?.offer) throw Error();
        owner.offer(session.generation, release.lease, release.binding);
      } catch { return failedBinding(session, io); }
    }
    const detach = deps.detach ?? detachHeadlessSupervisor;
    return await startHeadless(session, runtime, io, childEnv, (options, markHandoff) => {
      markHandoff();
      return detach(options);
    },
      () => { if (release.binding) owner?.cancel?.(session.generation); });
  }
  const run = delivery && deliveryOwner ? compactRunner(session, compact!.selection, delivery, deliveryOwner) : deps.run ?? runTrackedChild;
  const exitCode = await superviseChild(session, runtime, io, childEnv, run, release.binding ? release : undefined, deps.worktree, false, !!delivery);
  let transcript: string | undefined;
  try { transcript = runtime.transcript?.(launch); } catch { /* optional */ }
  if (transcript) io.stdout(`Transcript: ${transcript}`);
  return exitCode;
}

interface SupervisedSession extends LaunchReceipt { lease?: WorktreeBinding; duties: string[]; release?: string; version?: 1 | 2; runtime?: "codex"; selection?: unknown; ticket?: string; mode?: string; branch?: string; recorded: boolean;
  compactBinding?: { selection: CompactSelection["record"]; startup: TrackedStartupLedger };
  operationAuthority?: string | null;
  lifecycle?: TrackedSessionSeal;
}

function verifyCompact(session: SupervisedSession, selection: CompactSelection, env: NodeJS.ProcessEnv) {
  if (!session.lifecycle || JSON.stringify(selection.record) !== JSON.stringify(session.compactBinding?.selection)) {
    throw new TrackedSelectionError("delivery");
  }
  verifyStart(session);
  verifyTrackedCommand(session.lifecycle, session.binary, env);
  selection.verify();
}

function compactDelivery(session: SupervisedSession, selection: CompactSelection, env: NodeJS.ProcessEnv, operations: TrackedDeliveryOwner["operations"]) {
  if (!session.lifecycle) throw new TrackedSelectionError("delivery");
  const { deployDir, deploymentId, generation, lifecycle } = session;
  const primerPath = resolve(deployDir, "primer.md");
  const read = sourceReader(deployDir, () => true);
  return createTrackedDelivery({ deploymentId, sessionId: generation, primerPath }, selection,
    () => text(read("primer.md", lifecycle.primer)), trackedRoleState(deployDir, lifecycle),
    () => { read("primer.md", lifecycle.primer); verifyCompact(session, selection, env); }, operations);
}

function claimCompactDispatch(session: SupervisedSession) {
  if (!session.lifecycle) throw new TrackedSelectionError("delivery");
  trackedRoleState(session.deployDir, session.lifecycle).advance("prepared", "offered");
}

const compactExitFailure = "PA could not verify the outcome after role confirmation";

function compactRunner(session: SupervisedSession, selection: CompactSelection, delivery: TrackedDelivery, owner: TrackedDeliveryOwner): TrackedRunner {
  return async (binary, args, options) => {
    let dispatched = false;
    // Remember the successful transition independently of current eligibility.
    // Only this dispatch can confirm the role. Resume already requires readiness.
    let confirmed = false;
    try {
      if (binary !== session.binary || options.cwd !== session.cwd || JSON.stringify(args) !== JSON.stringify(session.args)) throw new TrackedSelectionError("delivery");
      verifyCompact(session, selection, options.env);
      claimCompactDispatch(session);
      dispatched = true;
      const result = await owner.run({ ...delivery,
        confirmRole() { delivery.confirmRole(); confirmed = true; },
        binary, args: Object.freeze([...args]), options: { cwd: options.cwd, env: { ...options.env } } });
      if (delivery.roleReady()) return result;
    } catch { /* Never replay or forward owner errors as native output. */ }
    if (dispatched) delivery.failRole();
    return { exitCode: 1, errorMessage: confirmed ? compactExitFailure : "Role setup was not confirmed" };
  };
}

function readCompactHandoff(deploymentId: string, runtime: TrackedRuntimeName, env: NodeJS.ProcessEnv, owner: TrackedDeliveryOwner) {
  if (!/^d-[0-9a-f]{6}$/.test(deploymentId) || !owner.restore || Object.is(owner.run, runTrackedChild)) throw new TrackedSelectionError("delivery");
  const { deployDir } = getDeployPaths(deploymentId);
  const read = sourceReader(deployDir, () => true);
  const file = lstatSync(resolve(deployDir, COMPACT_LAUNCH_FILE));
  if (!file.isFile() || file.nlink !== 1 || file.mode & 0o077) throw new TrackedSelectionError("delivery");
  const session = JSON.parse(text(read(COMPACT_LAUNCH_FILE))) as SupervisedSession;
  if (session.deploymentId !== deploymentId || session.deployDir !== deployDir || session.runtimeName !== runtime ||
      session.compactBinding?.selection.intent.launch !== "headless" || !session.lifecycle) throw new TrackedSelectionError("delivery");
  // Resolve only after the independent registry accepts the original bytes.
  verifyStart(session);
  const operations = owner.operations;
  if (session.operationAuthority !== (operations ? operations.authorityPin() : null)) throw new TrackedSelectionError("delivery");
  const selection = owner.restore(deploymentId);
  if (!selection) throw new TrackedSelectionError("delivery");
  verifyCompact(session, selection, env);
  return { session, selection, delivery: compactDelivery(session, selection, env, operations) };
}

/** PA-internal recovery entry point. It restores confirmed role/reference access
 * of a still-running handoff; it never claims or dispatches a native process. */
export function resumeCompactDelivery(deploymentId: string, runtime: TrackedRuntimeName, env: NodeJS.ProcessEnv, owner: TrackedDeliveryOwner) {
  return readCompactHandoff(deploymentId, runtime, env, owner).delivery.resume();
}

async function superviseCompact(deploymentId: string, runtime: TrackedRuntime, io: TrackedRunIo, env: NodeJS.ProcessEnv, owner: TrackedDeliveryOwner, worktree?: TrackedWorktreeDependencies): Promise<number> {
  try {
    if (!runtime.compactDelivery) throw new TrackedSelectionError("delivery");
    const { session, selection, delivery } = readCompactHandoff(deploymentId, runtime.runtime, env, owner);
    verifyStart(session, true);
    const child = { ...env };
    delete child[PA_HEADLESS_SUPERVISOR_ENV];
    delete child.PA_HEADLESS_DIGEST;
    return await superviseChild(session, runtime, io, child, compactRunner(session, selection, delivery, owner), undefined, worktree, true, true);
  } catch {
    io.stderr("PA did not confirm this background supervisor.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "The outcome of this supervisor attempt is not confirmed",
      source: "Tracked background handoff",
      reason: "PA could not verify the retained start, take its one-use claim or confirm the outcome. Do not infer that the original work did not start",
      correction: "Ask the PA launch owner to inspect the retained attempt. Impact: read-only. Actor: operator. Approval: none. Prerequisite: the original deployment reference",
      resumeAction: "Keep the original record and wait for the owner to reconcile it before another start",
    }, 1900));
    return 1;
  }
}

/** Another running session of the same team and mode in the same folder, other than the caller. Codex child exit does not establish launcher settlement. */
function findSameWorkSession(read: () => DeploymentStatus[], want: { cwd: string; team: string; mode?: string; caller?: string; conservative?: boolean }): string | undefined {
  let sessions: DeploymentStatus[];
  try { sessions = read(); }
  catch (error) {
    // No registry yet means no session is recorded anywhere; any other read failure leaves the folder unverified.
    if (error instanceof RegistryReadError && error.reason === "registry-missing") return undefined;
    return "unreadable";
  }
  return sessions.find(s => s.deploy_id !== want.caller && s.status === "running" && s.team === want.team && (s.mode ?? undefined) === want.mode
    && (s.worktree_root === want.cwd || s.repo === want.cwd) && (s.runtime === "codex" || want.conservative || s.pid === undefined || pidAlive(s.pid)))?.deploy_id;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Re-runs this CLI detached, as `run`, with only the supervisor marker added. The terminal is not used. */
export const detachHeadlessSupervisor: HeadlessDetacher = ({ deploymentId, cwd, env, logPath }) => new Promise(resolveStarted => {
  const entry = process.argv[1];
  if (!entry) { resolveStarted(false); return; }
  let fd: number | undefined;
  try {
    fd = openSync(logPath, "a", 0o600);
    const child = spawn(process.execPath, [...process.execArgv, entry, "run"], { cwd, env: { ...env, [PA_HEADLESS_SUPERVISOR_ENV]: deploymentId }, detached: true, stdio: ["ignore", fd, fd] });
    child.once("spawn", () => { child.unref(); resolveStarted(true); });
    child.once("error", () => resolveStarted(false));
  } catch { resolveStarted(false); }
  finally { if (fd !== undefined) closeSync(fd); }
});

async function startHeadless(session: SupervisedSession, runtime: TrackedRuntime, io: TrackedRunIo, env: NodeJS.ProcessEnv,
    detach: (options: Parameters<HeadlessDetacher>[0], markHandoff: () => void, markConfirmed: () => void) => Promise<boolean>,
    cancel: () => void, inert: boolean | "offered" = false): Promise<number> {
  const { deploymentId, deployDir, team, cwd } = session;
  const logPath = resolve(deployDir, HEADLESS_LOG_FILE);
  let started = false;
  let handedOff = false;
  let confirmed = false;
  try {
    const serialized = JSON.stringify(session);
    // Old Pi and Claude supervisors read the legacy file before claiming.
    // Old Codex claims even earlier, after reading supervisor.digest.
    writeFileSync(resolve(deployDir, inert ? COMPACT_LAUNCH_FILE : HEADLESS_LAUNCH_FILE), serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (!inert && (session.version || session.lease)) {
      env = { ...env, PA_HEADLESS_DIGEST: launchDigest(serialized, env) };
      if (session.version) writeFileSync(resolve(deployDir, "supervisor.digest"), env.PA_HEADLESS_DIGEST!, { flag: "wx", mode: 0o600 });
    }
    try { verifyStart(session); }
    catch { cancel(); io.stderr(startFailure(deploymentId, "unconfirmed")); return 1; }
    started = await detach({ deploymentId, cwd, env, logPath }, () => { handedOff = true; }, () => { confirmed = true; });
  } catch {
    if (handedOff) {
      io.stderr(runtime.label + " background start is uncertain.\n" + formatBoundedFiveFieldDiagnostic({
        condition: `PA retained the start record for ${deploymentId}`, source: "Detached supervisor handoff",
        reason: inert === "offered" ? "PA could not confirm the handoff. The supervisor may have received it and work may have started"
          : confirmed ? "Role setup was confirmed. PA stopped further access, but work may have completed before the background launch failed"
          : inert ? "PA could not confirm role delivery. Further dependent work remains withheld" : "PA did not receive a reliable start response",
        correction: `Inspect pa status ${deploymentId}. Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access`,
        resumeAction: "Follow the original deployment and reconcile its state before another launch",
      }));
      return 1;
    }
  }
  if (!started) {
    cancel();
    if (session.recorded) {
      try { finalizeTrackedSession({ deploymentId, team, deployDir, inert: !!inert, exitCode: 127, errorMessage: "the headless supervisor could not be started", cli: runtime.cli, label: runtime.label, native: session.version ? "failed" : undefined }); } catch { /* reported below */ }
    }
    if (inert && !handedOff) {
      io.stderr("PA stopped before handing over the background session.\n" + formatBoundedFiveFieldDiagnostic({
        condition: `PA retained the start attempt for ${deploymentId}. No background work was dispatched`,
        source: "Background launch preparation",
        reason: "PA could not prepare or verify the handoff. The final registry status may need reconciliation",
        correction: `Inspect pa status ${deploymentId} with the launch owner. Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access`,
        resumeAction: "Wait for the owner to reconcile the record and verify startup access before a new launch",
      }, 1900));
      return 1;
    }
    if (session.version) {
      io.stderr(notStarted(runtime, "PA could not start the Codex supervisor", `Check pa status ${deploymentId} before retrying`));
      return 1;
    }
    io.stderr(`Session not started: the background ${runtime.label} session ${deploymentId} could not be started.${session.recorded ? " It is recorded as crashed." : ""} Run the command again, or run it without --headless.`);
    return 1;
  }
  if (inert) {
    io.stdout(inert === "offered" ? `Inert background handoff accepted: ${deploymentId}. Role delivery is not yet confirmed; no native process was started.`
      : `Inert background handoff confirmed role delivery: ${deploymentId}. No native process was started.`);
    return 0;
  }
  io.stdout(`Started in the background: ${deploymentId}. This command returns now; the session keeps running.`);
  io.stdout(`Output: ${logPath}`);
  if (session.recorded) io.stdout(`Follow it with: ${session.version ? "pa" : runtime.cli} status ${deploymentId}`);
  return 0;
}

function launchDigest(serialized: string, env: NodeJS.ProcessEnv): string {
  return createHash("sha256").update(JSON.stringify([serialized, env.PA_CODEX_LAUNCH, env.PA_MODEL,
    env.PA_REPO_ROOT, env.PA_WORKTREE_ROOT, env.PA_CONTEXT_STARTED_AT])).digest("hex");
}

/** Detached side of `run --headless`: runs the recorded launch and records its outcome. */
async function superviseHeadless(deploymentId: string, runtime: TrackedRuntime, io: TrackedRunIo, env: NodeJS.ProcessEnv, run: TrackedRunner, owner: TrackedRunDependencies["releaseOwner"], worktree?: TrackedWorktreeDependencies): Promise<number> {
  let session: SupervisedSession;
  let claimed: { deployDir: string; team: string } | undefined;
  let supervisor: ReturnType<typeof holdTrackedLock> | undefined;
  using ownership = { [Symbol.dispose]() { supervisor?.[Symbol.dispose](); } };
  try {
    if (!/^d-[0-9a-f]{6}$/.test(deploymentId)) throw new Error("invalid deployment id");
    const deployDir = getDeployPaths(deploymentId).deployDir;
    // An incompatible supervisor must not claim or settle compact work,
    // even when its launch file cannot be parsed. Leave legacy validation and
    // its settlement order alone for records without a compact journal.
    if (existsSync(resolve(deployDir, "compact-session.sqlite"))) throw Error("this supervisor cannot restore the startup selection");
    if (runtime.runtime === "codex") {
      if (!env.PA_HEADLESS_DIGEST || env.PA_DEPLOYMENT_ID !== deploymentId || env.PA_DEPLOYMENT_DIR !== deployDir ||
          readFileSync(resolve(deployDir, "supervisor.digest"), "utf8") !== env.PA_HEADLESS_DIGEST) throw Error();
      supervisor = holdTrackedLock(resolve(deployDir, "codex-owner.sqlite"), "supervise",
        JSON.stringify([deploymentId, env.PA_CONTEXT_STARTED_AT]));
      const status = queryDeploymentStatus(deploymentId);
      if (status?.status !== "running" || status.runtime !== "codex" || status.team !== env.PA_TEAM ||
          status.repo !== env.PA_REPO || (status.mode ?? "") !== env.PA_MODE || (status.ticket_id ?? "") !== env.PA_TICKET_ID ||
          status.started_at !== env.PA_CONTEXT_STARTED_AT) throw Error();
      writeFileSync(resolve(deployDir, "supervisor.started"), String(process.pid), { flag: "wx", mode: 0o600 });
      claimed = { deployDir, team: status.team };
    }
    const raw = readFileSync(resolve(deployDir, HEADLESS_LAUNCH_FILE), "utf8");
    session = JSON.parse(raw) as SupervisedSession;
    if (session.compactBinding !== undefined || session.lifecycle !== undefined) throw Error("this supervisor cannot restore the startup selection");
    if (session.lease && (env.PA_HEADLESS_DIGEST !== launchDigest(raw, env) ||
        session.lease.path !== session.cwd || session.lease.ticket !== env.PA_TICKET_ID)) throw Error("launch file does not match");
    if (session.deploymentId !== deploymentId || session.deployDir !== deployDir || typeof session.binary !== "string" || !Array.isArray(session.args)) throw Error("launch file does not match");
    if (runtime.runtime === "codex") {
      if (!((session.version === 1 && session.selection === undefined) || (session.version === 2 && session.selection !== undefined)) ||
          session.runtime !== "codex" || !session.recorded ||
          env.PA_HEADLESS_DIGEST !== launchDigest(raw, env) || env.PA_DEPLOYMENT_ID !== deploymentId ||
          env.PA_DEPLOYMENT_DIR !== deployDir || env.PA_REPO !== session.cwd || env.PA_TEAM !== session.team ||
          env.PA_MODE !== (session.mode ?? "") || env.PA_TICKET_ID !== (session.ticket ?? "") ||
          !runtime.background?.validate(session.binary, session.args, env, session.selection)) throw Error();
      if (session.branch) {
        const selected = resolveTrackedWorktree({ cwd: session.cwd, ticket: session.ticket!, dryRun: true, env });
        if (selected.kind !== "reused" || selected.cwd !== session.cwd || selected.branch !== session.branch ||
            selected.repoRoot !== env.PA_REPO_ROOT) throw Error();
      }

    } else if (session.version !== undefined || session.runtime !== undefined || session.args[0] !== "--print") throw Error("launch file does not match");
  } catch (error) {
    if (runtime.runtime === "codex") {
      if (claimed) {
        try {
          finalizeTrackedSession({ ...claimed, deploymentId, cli: "pa", label: runtime.label, exitCode: 127,
            native: "failed", errorMessage: "Background launch verification failed" });
        } catch { /* The start record and single-use claim remain for reconciliation. */ }
      }
      io.stderr(notStarted(runtime, "PA could not verify the recorded background launch", /^d-[0-9a-f]{6}$/.test(deploymentId)
        ? `Inspect pa status ${deploymentId} with the PA owner and verify the launcher outcome before retrying`
        : "Inspect pa status --running with the PA owner", "Background supervisor handoff"));
      return 1;
    }
    io.stderr(`Headless session not started: ${short(error)}.`);
    return 1;
  }
  const childEnv = { ...env };
  delete childEnv[PA_HEADLESS_SUPERVISOR_ENV];
  delete childEnv.PA_HEADLESS_DIGEST;
  // Take the single-use start before claiming the release. A duplicate
  // supervisor must never settle an attempt already owned by another process.
  try {
    if (session.runtimeName !== runtime.runtime) throw Error();
    verifyStart(session, true);
  } catch { io.stderr(startFailure(deploymentId, "unconfirmed")); return 1; }
  let held: HeldRelease | undefined;
  if (session.release) {
    try {
      if (!owner?.claim) throw Error();
      held = owner.claim(session.generation, session.release);
    } catch { return failedBinding(session, io); }
  }
  using retention = { [Symbol.dispose]() { held?.lease.dispose(); } };
  return await superviseChild(session, runtime, io, childEnv, run, held, worktree, true);
}

// Only before handoff, or under the exclusive start claim before spawn.
function failedBinding(session: SupervisedSession, io: TrackedRunIo, cause: "binding" | "tasks" = "binding") {
  const { deploymentId, team } = session;
  try {
    const { event } = reconcileTerminalRegistryEventIfAbsent({ deployment_id: deploymentId, team,
      timestamp: new Date().toISOString(), event: "completed", status: "failed", exit_code: 1,
      summary: "PA could not prepare the session connections. The runtime did not start." });
    if (event.event !== "completed" || event.status !== "failed") throw Error();
  } catch { io.stderr(startFailure(deploymentId, "unconfirmed")); return 1; }
  io.stderr(startFailure(deploymentId, cause));
  return 1;
}

// A missing or unreadable launch receipt must not promote staged success.
// The bridge invalidates this pre-existing file independently of the deny marker.
function codexOutcomeIntact(directory: string, nonce?: string): boolean {
  try {
    return !!nonce && readFileSync(resolve(directory, "codex-outcome"), "utf8") === nonce &&
      !existsSync(resolve(directory, "codex-denied"));
  } catch { return false; }
}

async function superviseChild(session: SupervisedSession, runtime: TrackedRuntime, io: TrackedRunIo, env: NodeJS.ProcessEnv, run: TrackedRunner, held?: HeldRelease, worktree?: TrackedWorktreeDependencies, claimed = false, inert = false): Promise<number> {
  const { deploymentId, team: teamName, deployDir, cwd, recorded } = session;
  try {
    if (session.runtimeName !== runtime.runtime) throw Error();
    verifyStart(session, !claimed);
  } catch { io.stderr(startFailure(deploymentId, "unconfirmed")); return 1; }
  const { label } = runtime;
  const cli = runtime.runtime === "codex" ? "pa" : runtime.cli;
  const paths = getDeployPaths(deploymentId);
  const stream = session.version && !inert ? runtime.background?.events(deployDir, name => {
    appendActivityEvent(createActivityEvent({ deployId: deploymentId, kind: "text", source: runtime.runtime, body: name }), paths.activityLogPath);
  }) : undefined;
  // Recovery cannot assume a missing PID means no child was spawned.
  if (runtime.runtime === "codex" && recorded) {
    writeFileSync(resolve(deployDir, "codex-spawning"), deploymentId, { flag: "wx", mode: 0o600 });
  }
  if (!inert) env.PA_HOOK_DUTIES = session.duties.join(",");
  const check = !inert && session.duties.includes(runtime.runtime + ".tool-check");
  let connection: Awaited<ReturnType<typeof serveChecks>> | undefined;
  try {
    if (check) {
      if (!held || !held.lease.eligible() || bindingDigest(held.binding) !== session.release) throw Error();
      connection = await serveChecks(held, session.generation, cwd);
    }
  } catch { return failedBinding(session, io); }
  using channel = connection;
  let owner: Awaited<ReturnType<typeof serveTasks>> | undefined;
  try { if (!inert) owner = await serveTasks(session, runtime.taskList?.(session.generation, env, cwd)); }
  catch { return failedBinding(session, io, "tasks"); }
  using taskChannel = owner;
  if (taskChannel) Object.assign(env, taskChannel.env);
  try { verifyStart(session); }
  catch { io.stderr(startFailure(deploymentId, "unconfirmed")); return 1; }
  if (channel) Object.assign(env, channel.env);
  // Held from before the start, so that no moment stays open between the runner's handlers and these.
  using signals = holdSignals();
  const result = await run(session.binary, session.args, { cwd, env, ...(stream ? { onData: (data: Buffer) => stream.push(data) } : {}), onPid: (pid: number) => {
    try { taskChannel?.attach(pid); } catch { /* No implicit access without proof. */ }
    try { channel?.attach(pid); } catch { /* A missing peer cannot authorize a check. */ }
    if (!recorded) return;
    let piTaskLaunchDigest;
    if (runtime.runtime === "pi" && run === runTrackedChild && env.PA_RUN_UTILITIES !== "0" && env.PA_CONTEXT_STARTED_AT) {
      try { piTaskLaunchDigest = recordTrackedPiChild(deploymentId, pid, env.PA_CONTEXT_STARTED_AT, cwd); }
      catch { /* Unqualified launches keep saved task timing. */ }
    }
    try { emitPidEvent({ deploymentId, team: teamName, pid, piTaskLaunchDigest }); } catch { /* the pid is optional evidence */ }
  } }).catch((error): TrackedChildResult => {
    if (!stream) throw error;
    return { exitCode: 127, errorMessage: "Codex process startup failed" };
  });
  await taskChannel?.finish();

  if (session.lease) {
    try { recordBinding(session.lease, "exit", env, worktree); }
    catch { io.stderr("PA could not verify the final branch binding. Session exit handling continues. The repository operator should reconcile the lease and ticket branch before relying on return preview."); }
  }
  if (!recorded) return result.exitCode;
  try {
    const native = runtime.runtime !== "codex" ? undefined : !codexOutcomeIntact(deployDir, env.PA_CODEX_LAUNCH)
      ? "failed" : stream?.finish() ?? "complete";
    const uncertainExit = inert && result.errorMessage === compactExitFailure;
    const errorMessage = uncertainExit ? compactExitFailure : runtime.runtime === "codex" && result.errorMessage ? "Codex process startup failed" : result.errorMessage;
    const settle = () => finalizeTrackedSession({ deploymentId, team: teamName, deployDir, native, inert, exitCode: result.exitCode, errorMessage, signal: result.signal ?? undefined, cli, label });
    let event: RegistryEvent;
    for (let attempt = 0; ; attempt++) {
      try { event = settle(); break; }
      catch (error) {
        if (!native || attempt >= 3) throw error;
        // The transaction may already have committed. Reconcile the same ID.
        await new Promise(resolveRetry => setTimeout(resolveRetry, 100 * 4 ** attempt));
      }
    }
    appendActivityEvent(createActivityEvent({ deployId: deploymentId, kind: event.event === "crashed" ? "error" : "text", source: runtime.runtime,
      body: event.event === "crashed" ? event.error ?? "crashed" : `Session finished: ${event.status}` }), paths.activityLogPath);
    if (event.event === "crashed" && uncertainExit) {
      io.stderr("The session outcome is uncertain. Work may have completed.\n" + formatBoundedFiveFieldDiagnostic({
        condition: `PA recorded a failure for ${deploymentId} after the host confirmed role setup`,
        source: "Tracked session exit check",
        reason: "PA could not verify the final session state or obtain a reliable result. Starting again could repeat work",
        correction: `Inspect pa status ${deploymentId} with the launch owner. Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access`,
        resumeAction: "Reconcile the original work and its effects with the owner before requesting another launch",
      }, 1900));
    } else if (event.event === "crashed" && inert && result.errorMessage === "Role setup was not confirmed") {
      io.stderr("Role setup was not confirmed.\n" + formatBoundedFiveFieldDiagnostic({
        condition: `PA retained launch attempt ${deploymentId} without confirming role setup`,
        source: "Tracked startup delivery check",
        reason: "PA could not verify the required startup inputs or confirm that the host applied the primer. Dependent work remains withheld",
        correction: "Ask the launch owner to inspect the original attempt. Impact: none. Actor: operator. Approval: none to ask. Prerequisite: retain the launch record",
        resumeAction: "Reconcile the original attempt before requesting another launch. PA checks admission again",
      }, 1900));
    } else if (event.event === "crashed" && runtime.runtime === "codex") {
      io.stderr("Codex session ended unexpectedly.\n" + formatBoundedFiveFieldDiagnostic({
        condition: `PA recorded ${deploymentId} as crashed`, source: "Codex process monitor",
        reason: result.signal ? "The session was interrupted" : result.errorMessage ? "Codex could not start" :
          `Codex exited with code ${result.exitCode}`,
        correction: `Inspect pa status ${deploymentId}. Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access`,
        resumeAction: "Verify the original outcome before another launch. PA checks admission again",
      }));
    } else if (event.event === "crashed") io.stderr(`Session ${deploymentId} did not finish cleanly: ${event.error}. The record is kept as crashed; no action is required.`);
    else if (event.fallback && runtime.runtime === "codex") io.stdout(`Codex session ${deploymentId} ended without a completion record. PA recorded a partial outcome. Inspect it with pa status ${deploymentId}.`);
    else if (event.fallback) io.stdout(`Session ${deploymentId} recorded as partial: it ended without a completion record. To set the outcome, run: ${cli} registry update ${deploymentId} --help`);
    else io.stdout(`Session ${deploymentId} recorded as ${event.status}.`);
    if (stream && event.status === "failed") return 1;
  } catch (error) {
    io.stderr(runtime.runtime === "codex" ? "Codex exited. The final record is uncertain.\n" + formatBoundedFiveFieldDiagnostic({
      condition: `PA could not confirm the result for ${deploymentId}`, source: "Codex settlement",
      reason: "Recording or reading the final result did not complete",
      correction: `Inspect pa status ${deploymentId} with the PA owner. Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access`,
      resumeAction: "Verify the original work and registry outcome before retrying",
    }, 1900) : `Session ${deploymentId} ended, but its final status could not be recorded (${short(error)}). The start record is kept; check it with: ${cli} status ${deploymentId}`);
  }
  return result.exitCode;
}
