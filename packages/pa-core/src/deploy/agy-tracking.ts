import { fork, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendActivityEvent, createActivityEvent } from "../activity/index.js";
import { getDeploymentDir, getDeploymentsDir } from "../paths.js";
import { queryDeploymentStatus, reconcileTerminalRegistryEventIfAbsent } from "../registry/index.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import { nowUtc } from "../time.js";
import type { AgyOptions } from "./agy-options.js";
import { emitPidEvent, emitTrackedStart } from "./events.js";
import { observeTrackedCheckout } from "./tracked-checkout.js";
import { bindTrackedExecutable, type TrackedExecutable } from "./tracked-effort.js";
import { HEADLESS_LOG_FILE, UNASSIGNED_TEAM } from "./tracked-run.js";

const dataKeys = new Set(["PA_AI_USAGE_HOME", "PA_REGISTRY_DB", "PA_PLATFORM_DATA", "PA_PLATFORM_CONFIG", "PA_PLATFORM_HOME"]);

interface Launch {
  id: string;
  executable: TrackedExecutable;
  model: string;
  ticket?: string;
}
interface Outcome {
  code: number;
  reason?: string;
}

function trackingEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PA_") || dataKeys.has(name)));
}

function trackingProblem(id: string, reason: string, state: "unconfirmed" | "not-started" | "exited" = "unconfirmed"): void {
  const context = state === "unconfirmed" ? ["agy tracking state is uncertain.", "PA could not confirm the launch"]
    : state === "not-started" ? ["agy session did not start.", "PA did not start a native session"]
    : ["agy exited. The final record is uncertain.", "PA could not confirm the terminal record"];
  process.stderr.write(context[0] + "\n" + formatBoundedFiveFieldDiagnostic({
    condition: `${context[1]} for ${id}`,
    source: "agy tracking lifecycle",
    reason,
    correction: `Inspect pa status ${id}. Impact: read-only. Actor: operator. Approval: none. Prerequisite: registry access`,
    resumeAction: "Follow the original deployment and reconcile its state before requesting a new launch",
  }) + "\n");
}

function activity(id: string, body: string, failed = false): void {
  appendActivityEvent(createActivityEvent({ deployId: id, source: "agy", kind: failed ? "error" : "text", body }));
}

function settle(id: string, outcome: Outcome): boolean {
  const base = { deployment_id: id, team: UNASSIGNED_TEAM, timestamp: nowUtc(), exit_code: outcome.code };
  const summary = outcome.reason ?? "agy exited normally. PA recorded a partial outcome because the result is unverified.";
  try {
    const result = reconcileTerminalRegistryEventIfAbsent(outcome.reason
      ? { ...base, event: "crashed", error: summary }
      : { ...base, event: "completed", status: "partial", summary });
    if (!result.retainedExisting) {
      try { activity(id, summary, !!outcome.reason); } catch { /* Registry owns terminal status. */ }
    }
    return true;
  } catch { return false; }
}

async function runNative(launch: Launch, headless: boolean, started: () => void): Promise<Outcome> {
  const { id, executable, model, ticket } = launch;
  const dir = getDeploymentDir(id);
  const cwd = process.cwd();
  let fd: number | undefined;
  let claimed = false;
  try {
    const record = queryDeploymentStatus(id);
    if (record?.runtime !== "agy" || record.status !== "running" || record.team !== UNASSIGNED_TEAM ||
        record.repo !== cwd || record.ticket_id !== ticket || record.models?.agy !== model) {
      throw new Error("registration unavailable");
    }
    // Each registered intent can be consumed once, even if its acknowledgement is lost.
    writeFileSync(resolve(dir, "agy-spawning"), "", { flag: "wx", mode: 0o600 });
    claimed = true;
    const prompt = readFileSync(resolve(dir, "primer.md"), "utf8");
    if (headless) fd = openSync(resolve(dir, HEADLESS_LOG_FILE), "wx", 0o600);
    const current = bindTrackedExecutable("agy", "/", process.env, true);
    if (current?.path !== executable.path || current.stamp !== executable.stamp) {
      return { code: 127, reason: "The agy executable changed after the model inventory check." };
    }
    const env = { ...trackingEnv(), PA_DEPLOYMENT_ID: id, ...(ticket ? { PA_TICKET_ID: ticket } : {}) };
    const child = spawn(executable.path, ["--model", model, headless ? "-p" : "-i", prompt], {
      cwd, env, shell: false, stdio: fd === undefined ? "inherit" : ["ignore", fd, fd],
    });
    return await new Promise((done) => {
      let reason: string | undefined;
      let interrupted: NodeJS.Signals | undefined;
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      const forward = (signal: NodeJS.Signals) => {
        interrupted ??= signal;
        child.kill(signal);
      };
      for (const signal of signals) process.on(signal, forward);
      child.once("error", () => { reason ??= "The native agy process could not be started."; });
      child.once("spawn", () => {
        try {
          emitPidEvent({ deploymentId: id, team: UNASSIGNED_TEAM, pid: child.pid! });
          activity(id, "Native agy process started.");
          started();
        } catch {
          reason = "PA could not confirm the native process record.";
          child.kill("SIGKILL");
        }
      });
      child.once("close", (code, signal) => {
        for (const name of signals) process.off(name, forward);
        const stop = signal ?? interrupted;
        const exit = code === null || code < 0 || (stop && code === 0) ? (stop ? 128 + constants.signals[stop] : 127) : code;
        done({ code: reason && exit === 0 ? 1 : exit,
          reason: reason ?? (stop ? "The native agy process was interrupted." : exit ? `The native agy process exited with code ${exit}.` : undefined) });
      });
    });
  } catch {
    if (!claimed) throw new Error("launch ownership unavailable");
    return { code: 127, reason: "PA could not prepare the native agy process." };
  } finally { if (fd !== undefined) closeSync(fd); }
}

async function runAndSettle(launch: Launch, headless: boolean, started: () => void): Promise<number | undefined> {
  let result: Outcome;
  try { result = await runNative(launch, headless, started); }
  catch { return; } // Ownership or storage may be uncertain. Do not settle another launch's record.
  return settle(launch.id, result) ? result.code : undefined;
}

function supervisorStartFailed(id: string): number {
  if (settle(id, { code: 127, reason: "PA could not start the agy supervisor." })) {
    trackingProblem(id, "PA recorded a supervisor startup failure", "not-started");
    return 127;
  }
  trackingProblem(id, "PA could not confirm the supervisor startup failure");
  return 1;
}

async function detach(launch: Launch, logPath: string): Promise<number> {
  const { id } = launch;
  let worker: ChildProcess;
  try {
    worker = fork(fileURLToPath(import.meta.url), [], {
      detached: true, env: trackingEnv(), stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
  } catch { return supervisorStartFailed(id); }

  type StartResult = "started" | "failed" | "unconfirmed" | "unspawned";
  const result = await new Promise<StartResult>((done) => {
    const timeout = setTimeout(() => finish("unconfirmed"), 10_000);
    function finish(status: StartResult) {
      clearTimeout(timeout);
      worker.unref();
      if (worker.connected) worker.disconnect();
      done(status);
    }
    worker.once("message", (message) => finish(message === "started" || message === "failed" ? message : "unconfirmed"));
    worker.once("exit", () => finish("unconfirmed"));
    worker.on("error", () => finish(worker.pid === undefined ? "unspawned" : "unconfirmed"));
    worker.once("spawn", () => {
      if (worker.connected) worker.send(launch, error => { if (error) finish("unconfirmed"); });
    });
  });
  if (result === "unspawned") return supervisorStartFailed(id);
  if (result === "started") {
    process.stdout.write(`Started agy tracking in the background for ${id}. Follow it with pa status ${id}.\nPrivate output: ${logPath}\n`);
    return 0;
  }
  trackingProblem(id, result === "failed" ? "PA recorded a failure before confirming the start" : "The detached supervisor did not confirm the start");
  return 1;
}

export async function runAgyTracking(options: AgyOptions, executable: TrackedExecutable, model: string, notices: string[]): Promise<number> {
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
  try {
    mkdirSync(getDeploymentsDir(), { recursive: true });
    mkdirSync(dir, { mode: 0o700 });
    const checkout = observeTrackedCheckout(cwd, trackingEnv());
    const repo = checkout.primaryRoot ?? checkout.checkoutRoot ?? cwd;
    writeFileSync(primer, [
      "# PA Session Primer", "", "Runtime: agy", "", "<deployment-context>",
      `deployment_id: ${id}`, `ticket_id: ${ticket ?? "none"}`,
      `cwd: ${JSON.stringify(cwd)}`, `repo: ${JSON.stringify(repo)}`, "</deployment-context>", "",
      ...notices.slice(0, 3), "",
      ...(options.objective ? ["## Objective", options.objective] : []),
    ].join("\n") + "\n", { flag: "wx", mode: 0o600 });
    emitTrackedStart({ deploymentId: id, team: UNASSIGNED_TEAM, runtime: "agy", binary: "agy", primer,
      logFile: log, models: { agy: model }, ticketId: ticket, repo: cwd, repoRoot: repo, worktreeRoot: checkout.checkoutRoot,
      mode: "tracking-only" });
  } catch {
    trackingProblem(id, "PA could not reserve the private files or confirm registration", "not-started");
    return 1;
  }
  process.stderr.write(notices.join("\n") + "\n");
  const launch = { id, executable, model, ticket };
  if (log) return detach(launch, log);
  const result = await runAndSettle(launch, false, () => {
    process.stderr.write(`Started agy tracking for ${id}. Follow it with pa status ${id}.\n`);
  });
  if (result === undefined) {
    trackingProblem(id, "The launcher could not confirm ownership or settlement");
    return 1;
  }
  process.stderr.write(result === 0
    ? `agy exited normally. PA recorded a partial outcome for ${id}.\n`
    : `PA recorded an agy process failure for ${id}. Inspect it with pa status ${id}.\n`);
  return result;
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
    if (!acknowledged) send(result === undefined ? "unconfirmed" : "failed");
    process.exitCode = result ?? 1;
  });
}
