import { fork, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendActivityEvent, createActivityEvent } from "../activity/index.js";
import { getDeploymentDir, getDeploymentsDir } from "../paths.js";
import { appendTrackedTeam } from "../primer/index.js";
import type { DeployMode, RegistryEvent, TeamConfig } from "../types.js";
import { getDeploymentEvents, queryDeploymentStatus, reconcileTerminalRegistryEventIfAbsent } from "../registry/index.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import { nowUtc } from "../time.js";
import type { AgyOptions } from "./agy-options.js";
import { agyArgv } from "./agy-permissions.js";
import { emitPidEvent, emitTrackedStart } from "./events.js";
import { observeTrackedCheckout } from "./tracked-checkout.js";
import { bindTrackedExecutable, type TrackedExecutable } from "./tracked-effort.js";
import { HEADLESS_LOG_FILE, UNASSIGNED_TEAM } from "./tracked-run.js";

const dataKeys = new Set(["PA_AI_USAGE_HOME", "PA_REGISTRY_DB", "PA_PLATFORM_DATA", "PA_PLATFORM_CONFIG", "PA_PLATFORM_HOME"]);

export interface Launch {
  id: string;
  team: string;
  mode?: string;
  hasTeam: boolean;
  executable: TrackedExecutable;
  model: string;
  ticket?: string;
  /** Required for every run. Anything but a boolean stops the run before a native start. */
  skipPermissions: boolean;
}

// Causes PA can prove happened before a native process existed.
const noStart = {
  permission: "The permission choice for this run was missing or invalid",
  changed: "The agy executable changed after PA checked it",
  prepare: "PA could not prepare the native agy process",
  spawn: "The native agy process could not be started",
} as const;
type NoStart = keyof typeof noStart;
interface Outcome {
  code: number;
  reason?: string;
  noStart?: NoStart;
}
const notStarted = (cause: NoStart): Outcome => ({ code: 127, reason: noStart[cause] + ". agy did not start.", noStart: cause });

function trackingEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PA_") || dataKeys.has(name)));
}

function trackingProblem(id: string, reason: string, state: "unconfirmed" | "not-started" | "unsettled" = "unconfirmed", settled = false,
    write: (text: string) => unknown = text => process.stderr.write(text)): void {
  const context = state === "unconfirmed" ? ["agy tracking state is uncertain.", "PA could not confirm the launch"]
    : state === "not-started" ? ["agy session did not start.", "PA did not start a native session"]
    : ["agy tracking state is uncertain.", "PA could not confirm the final record"];
  write(context[0] + "\n" + formatBoundedFiveFieldDiagnostic({
    condition: `${context[1]} for ${id}`,
    source: "agy tracking lifecycle",
    reason,
    correction: `Inspect pa status ${id}. Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access`,
    // A settled no-start leaves only its cause to fix.
    resumeAction: settled ? "Fix the cause, then start a new run. PA checks a new run again and does not repeat this one"
      : "Follow the original deployment and reconcile its state before requesting a new launch",
  }) + "\n");
}

function activity(id: string, body: string, failed = false): void {
  appendActivityEvent(createActivityEvent({ deployId: id, source: "agy", kind: failed ? "error" : "text", body }));
}

function settle({ id, team }: Launch, outcome: Outcome): boolean {
  const base = { deployment_id: id, team, timestamp: nowUtc(), exit_code: outcome.code };
  const summary = outcome.reason ?? "agy exited normally. PA recorded a partial outcome because the result is unverified.";
  const event: RegistryEvent = outcome.reason ? { ...base, event: "crashed", error: summary }
    : { ...base, event: "completed", status: "partial", summary };
  try {
    const { retainedExisting } = reconcileTerminalRegistryEventIfAbsent(event);
    // Others may have settled first. Keep their records and confirm only if every one holds this outcome.
    if (retainedExisting) return getDeploymentEvents(id).filter(({ event: name }) => name === "completed" || name === "crashed")
      .every(recorded => (["event", "team", "exit_code", "status", "error", "summary"] as const)
        .every(key => (recorded[key] ?? null) === (event[key] ?? null)));
    try { activity(id, summary, !!outcome.reason); } catch { /* Registry owns terminal status. */ }
    return true;
  } catch { return false; }
}

function requireRunning({ id, team, mode, ticket, model }: Launch): void {
  const record = queryDeploymentStatus(id);
  if (record?.runtime !== "agy" || record.status !== "running" || record.team !== team || record.mode !== mode ||
      record.repo !== process.cwd() || record.ticket_id !== ticket || record.models?.agy !== model) {
    throw new Error("registration unavailable");
  }
}

/** Each registered intent can be consumed once, even if its acknowledgement is lost. Throws unless this caller now owns it. */
function claim(launch: Launch): void {
  requireRunning(launch);
  writeFileSync(resolve(getDeploymentDir(launch.id), "agy-spawning"), "", { flag: "wx", mode: 0o600 });
}

async function runNative(launch: Launch, headless: boolean, started: () => void): Promise<Outcome> {
  const { id, executable, model, ticket, team, mode, hasTeam } = launch;
  const dir = getDeploymentDir(id);
  const cwd = process.cwd();
  let fd: number | undefined;
  let owned = false;
  let child: ChildProcess | undefined;
  try {
    claim(launch);
    owned = true;
    if (typeof launch.skipPermissions !== "boolean") return notStarted("permission");
    const primer = resolve(dir, "primer.md");
    // Team resources may exceed native argv limits. Keep their contents private.
    const prompt = hasTeam
      ? `Read the PA primer at ${JSON.stringify(primer)} first. Follow its instructions and begin the assigned work.`
      : readFileSync(primer, "utf8");
    // Append, so that a tool that outlives agy cannot write over a later notice.
    if (headless) fd = openSync(resolve(dir, HEADLESS_LOG_FILE), "ax", 0o600);
    const current = bindTrackedExecutable("agy", "/", process.env, true);
    if (current?.path !== executable.path || current.stamp !== executable.stamp) {
      return notStarted("changed");
    }
    const env = {
      ...trackingEnv(), PA_DEPLOYMENT_ID: id, ...(ticket ? { PA_TICKET_ID: ticket } : {}),
      ...(hasTeam ? { PA_TEAM: team, PA_MODE: mode ?? "", PA_MODEL: model, PA_DEPLOYMENT_DIR: dir, PA_TRACK_ONLY: "1" } : {}),
    };
    const argv = agyArgv(model, headless, launch.skipPermissions, prompt);
    // Someone may have ended this run while PA prepared it. Then nothing starts, and their record stays.
    requireRunning(launch);
    const native = child = spawn(executable.path, argv, {
      cwd, env, shell: false, stdio: fd === undefined ? "inherit" : ["ignore", fd, fd],
    });
    return await new Promise((done) => {
      let reason: string | undefined;
      let interrupted: NodeJS.Signals | undefined;
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      const forward = (signal: NodeJS.Signals) => {
        interrupted ??= signal;
        native.kill(signal);
      };
      for (const signal of signals) process.on(signal, forward);
      native.once("error", () => { reason ??= noStart.spawn + "."; });
      native.once("spawn", () => {
        try {
          emitPidEvent({ deploymentId: id, team, pid: native.pid! });
          activity(id, "Native agy process started.");
          started();
        } catch {
          reason = "PA could not confirm the native process record.";
          native.kill("SIGKILL");
        }
      });
      native.once("close", (code, signal) => {
        for (const name of signals) process.off(name, forward);
        // No PID means that the system never created the process.
        if (native.pid === undefined) return done(notStarted("spawn"));
        const stop = signal ?? interrupted;
        const exit = code === null || code < 0 || (stop && code === 0) ? (stop ? 128 + constants.signals[stop] : 127) : code;
        done({ code: reason && exit === 0 ? 1 : exit,
          reason: reason ?? (stop ? "The native agy process was interrupted." : exit ? `The native agy process exited with code ${exit}.` : undefined) });
      });
    });
  } catch {
    if (!owned) throw new Error("launch ownership unavailable");
    return child ? { code: 127, reason: "PA lost track of the native agy process." } : notStarted("prepare");
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** Returns nothing unless the registry holds this exact outcome. */
async function runAndSettle(launch: Launch, headless: boolean, started: () => void): Promise<Outcome | undefined> {
  let result: Outcome;
  try {
    result = await runNative(launch, headless, started);
    // Nothing ran, so the run may have been changed or ended meanwhile. Then it is not this launch's to settle.
    if (result.noStart) requireRunning(launch);
  } catch { return; } // Ownership or storage may be uncertain. Do not settle another launch's record.
  return settle(launch, result) ? result : undefined;
}

function reportNoStart(id: string, cause: NoStart): void {
  trackingProblem(id, noStart[cause] + ". PA recorded the failure", "not-started", true);
}

/** The caller has left. Keep the notice in the private log and, separately, in the activity record. */
function reportUnsettled(id: string): void {
  trackingProblem(id, "The registry did not confirm the outcome that the background launcher observed", "unsettled", false, text => {
    try {
      writeFileSync(resolve(getDeploymentDir(id), HEADLESS_LOG_FILE), "\n" + text, { flag: "a", mode: 0o600 });
    } catch { /* The activity record may still accept it. */ }
    try { activity(id, text, true); } catch { /* pa status still shows what the registry holds. */ }
  });
}

function supervisorStartFailed(launch: Launch): number {
  const { id } = launch;
  try { claim(launch); } catch {
    trackingProblem(id, "The agy supervisor did not start, and another launcher may own this run");
    return 1;
  }
  if (settle(launch, { code: 127, reason: "PA could not start the agy supervisor." })) {
    trackingProblem(id, "PA recorded a supervisor startup failure", "not-started", true);
    return 127;
  }
  trackingProblem(id, "PA could not confirm the supervisor startup failure");
  return 1;
}

export async function detach(launch: Launch, logPath: string): Promise<number> {
  const { id } = launch;
  let worker: ChildProcess;
  try {
    worker = fork(fileURLToPath(import.meta.url), [], {
      detached: true, env: trackingEnv(), stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
  } catch { return supervisorStartFailed(launch); }

  type StartResult = "started" | "failed" | "unconfirmed" | "unspawned" | NoStart;
  const result = await new Promise<StartResult>((done) => {
    const timeout = setTimeout(() => finish("unconfirmed"), 10_000);
    function finish(status: StartResult) {
      clearTimeout(timeout);
      worker.unref();
      if (worker.connected) worker.disconnect();
      done(status);
    }
    worker.once("message", (message) => finish(message === "started" || message === "failed" ||
      typeof message === "string" && Object.hasOwn(noStart, message) ? message as StartResult : "unconfirmed"));
    worker.once("exit", () => finish("unconfirmed"));
    worker.on("error", () => finish(worker.pid === undefined ? "unspawned" : "unconfirmed"));
    worker.once("spawn", () => {
      if (worker.connected) worker.send(launch, error => { if (error) finish("unconfirmed"); });
    });
  });
  if (result === "unspawned") return supervisorStartFailed(launch);
  if (result === "started") {
    process.stdout.write(`Started agy tracking in the background for ${id}. Follow it with pa status ${id}.\nPrivate output: ${logPath}\n`);
    return 0;
  }
  if (Object.hasOwn(noStart, result)) {
    reportNoStart(id, result as NoStart);
    return 1; // The record holds 127. A background start keeps its established exit code.
  }
  trackingProblem(id, result === "failed" ? "PA recorded a failure before confirming the start" : "The detached supervisor did not confirm the start");
  return 1;
}

export async function runForeground(launch: Launch): Promise<number> {
  const { id } = launch;
  let started = false;
  const result = await runAndSettle(launch, false, () => {
    started = true;
    process.stderr.write(`Started agy tracking for ${id}. Follow it with pa status ${id}.\n`);
  });
  if (!result) {
    if (started) trackingProblem(id, "The registry did not confirm the outcome that the launcher observed", "unsettled");
    else trackingProblem(id, "The launcher could not confirm ownership or settlement");
    return 1;
  }
  if (result.noStart) reportNoStart(id, result.noStart);
  else process.stderr.write(result.code === 0
    ? `agy exited normally. PA recorded a partial outcome for ${id}.\n`
    : `PA recorded an agy process failure for ${id}. Inspect it with pa status ${id}.\n`);
  return result.code;
}

export async function runAgyTracking(options: AgyOptions, executable: TrackedExecutable, model: string, notices: string[],
    config?: TeamConfig, selectedMode?: DeployMode): Promise<number> {
  const team = config?.name ?? UNASSIGNED_TEAM;
  const mode = config ? selectedMode?.id : "tracking-only";
  const id = `d-${randomBytes(3).toString("hex")}`;
  const dir = getDeploymentDir(id);
  const primer = resolve(dir, "primer.md");
  const log = options.headless ? resolve(dir, HEADLESS_LOG_FILE) : undefined;
  const ticket = options.ticket ?? (process.env.PA_TICKET_ID || undefined);
  const cwd = process.cwd();
  if (log && (log.length > 4096 || /[\p{C}]/u.test(log))) {
    trackingProblem(id, "The private log path could not be displayed safely", "not-started");
    return 1;
  }
  const checkout = observeTrackedCheckout(cwd, trackingEnv());
  const repo = checkout.primaryRoot ?? checkout.checkoutRoot ?? cwd;
  let body = [
    "# PA Session Primer", "", "Runtime: agy", "", "<deployment-context>",
    `deployment_id: ${id}`, `team_name: ${team}`, `mode: ${mode ?? "none"}`, `ticket_id: ${ticket ?? "none"}`,
    `cwd: ${JSON.stringify(cwd)}`, `repo: ${JSON.stringify(repo)}`, "</deployment-context>", "",
    ...notices, "",
    ...(options.objective ? ["## Objective", options.objective, ""] : []),
  ].join("\n");
  if (config) {
    try {
      body = appendTrackedTeam("agy", body + "\n", config, selectedMode, {
        DEPLOY_ID: id, TEAM_NAME: team, TODAY: new Date().toISOString().slice(0, 10), TICKET_ID: ticket ?? "",
      }, cwd);
      body += "\n\nUse only available native tools. PA task tracking, delegation and managed workflows are unavailable.\n";
    } catch {
      process.stderr.write("agy session did not start.\n" + formatBoundedFiveFieldDiagnostic({
        condition: "PA could not prepare the team instructions",
        source: "Team primer",
        reason: "A selected objective, role, instruction or guide could not be loaded safely",
        correction: "Check the selected configuration with the team owner. Impact: read-only. Actor: operator. Approval: none. Prerequisite: access to the team configuration",
        resumeAction: "Retry the request once the team owner confirms the resources are available",
      }) + "\n");
      return 1;
    }
  }
  try {
    mkdirSync(getDeploymentsDir(), { recursive: true });
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(primer, body, { flag: "wx", mode: 0o600 });
    emitTrackedStart({ deploymentId: id, team, runtime: "agy", binary: "agy", primer,
      logFile: log, models: { agy: model }, ticketId: ticket, repo: cwd, repoRoot: repo, worktreeRoot: checkout.checkoutRoot,
      mode, agents: selectedMode?.agents ?? config?.agents.map(agent => agent.name) });
  } catch {
    trackingProblem(id, "PA could not reserve the private files or confirm registration", "not-started");
    return 1;
  }
  process.stderr.write(notices.join("\n") + "\n");
  const launch: Launch = { id, executable, model, ticket, team, mode, hasTeam: !!config,
    skipPermissions: options["dangerously-skip-permissions"] === true };
  return log ? detach(launch, log) : runForeground(launch);
}

// The worker is an internal module entry point. No public flags or environment
// variables can select it. The launch travels on the private parent IPC channel.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.send) {
  process.once("message", async (launch: Launch) => {
    let acknowledged = false;
    const send = (message: string) => {
      if (process.connected) process.send?.(message, () => { if (process.connected) process.disconnect?.(); });
    };
    const result = await runAndSettle(launch, true, () => { acknowledged = true; send("started"); });
    if (!acknowledged) send(result ? result.noStart ?? "failed" : "unconfirmed");
    else if (!result) reportUnsettled(launch.id);
    process.exitCode = result?.code ?? 1;
  });
}
