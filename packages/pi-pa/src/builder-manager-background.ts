import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  advanceManagerBackgroundPhaseDispatch, emitCompletedEvent, emitPidEvent, emitStartedEvent, getDeployPaths, JsonWorkflowError,
  observeRetainedRepositoryTicketSlot, readProcessFingerprint, resolveRepoExecutionPath, workflowDigest,
} from "@pa-platform/pa-core";
import { createManagerDeployDir, type ManagerCaller } from "./builder-manager.js";
import { readManagerDispatches } from "./builder-manager-delegation.js";
import {
  handoffManagerBackgroundWorker, inspectBackgroundPhase, readManagerBackgroundRegistry, readManagerOriginalAttempt,
  reserveManagerBackgroundWorker, reserveManagerDelegatedPhase, type ManagerPhaseInput,
} from "./builder-manager-phase.js";
import { builderPhaseLaunchNote, createBuilderPhaseEvidenceRoot } from "./builder-phase-attempt.js";
import { recordPiProcessIdentity } from "./process-identity.js";
import { cleanupPiPromptArgs, preparePiPrompt } from "./prompt-transport.js";
import { awaitSelectedPiChild, resolveSelectedPiLaunch, selectedPiEnvironment, SELECTED_JOURNAL_ARGUMENT } from "./selected-pi-launch.js";
import { TreehouseClient } from "./treehouse.js";

const timeoutSeconds = 1800;
const fail = (gate: string): never => { throw new JsonWorkflowError("WORKFLOW_UNCERTAIN", gate, "builder-manager-background-owner"); };
const hash = (value: unknown) => workflowDigest(JSON.stringify(value));
const role = { PA_TEAM: "builder", PA_MODE: "implement", PA_PI_EXECUTION_MODE: "background" };
function runtimePair(env: NodeJS.ProcessEnv): { provider: string; model: string } {
  const provider = env.PA_PROVIDER, model = env.PA_MODEL;
  if (!provider || !/^[a-z][a-z0-9-]{0,63}$/.test(provider) || !model || !/^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,255}$/.test(model)) return fail("manager-background-model");
  return { provider, model };
}

/** Native foreground Manager only. Wait for custody handoff, not the phase.
 * The detached process gets no TTY or conversation input; it owns one phase. */
export async function dispatchManagerBackground(caller: ManagerCaller, input: ManagerPhaseInput) {
  const selected = resolveSelectedPiLaunch();
  if (!selected) return fail("manager-background-selected-host");
  runtimePair(process.env);
  const baseEnvironment = selectedPiEnvironment(selected, process.env);
  const original = { deploymentId: caller.actor.deploymentId, requestId: input.requestId };
  const retained = readManagerDispatches(caller.owner).find(row => row.requestId === input.requestId);
  if (retained) {
    if (retained.deploymentId !== original.deploymentId || retained.phaseId !== input.phaseId || retained.runId !== input.runId
      || retained.subjectSha256 !== input.subjectSha256 || retained.decisionId !== input.decisionId) return fail("manager-background-original-request");
    return readManagerOriginalAttempt(caller, original); // observational retry only
  }
  const workerId = `d-${randomBytes(3).toString("hex")}`;
  const retainedIntent = reserveManagerDelegatedPhase(caller, input);
  const dir = createManagerDeployDir(workerId);
  createBuilderPhaseEvidenceRoot(dir);
  const slot = reserveManagerBackgroundWorker(caller, input, workerId);
  const env = selectedPiEnvironment(selected, { ...baseEnvironment, ...role, PA_DEPLOYMENT_ID: workerId, PA_DEPLOYMENT_DIR: dir,
    PA_ACTIVITY_LOG: getDeployPaths(workerId).activityLogPath, PA_TICKET_ID: caller.key.ticket,
    PA_REPO_KEY: caller.key.repoKey, PA_REPO_ROOT: caller.key.repoRoot, PA_REPO: retainedIntent.worktreeRoot, PA_WORKTREE_ROOT: retainedIntent.worktreeRoot,
    PA_ROGUE_ONE: undefined, PA_MAX_RUNTIME: String(timeoutSeconds) });
  // Complete the native stop before importing the supervisor. The lease is
  // bound and reread before SIGCONT. No fallback to the ordinary runner.
  caller.owner.assertCurrent(caller.actor, caller.generation);
  const child = spawn(selected.nodeFile, ["--input-type=module", "--eval",
    'process.kill(process.pid,"SIGSTOP"); await (await import(process.argv[1])).runBoundManagerBackground();', import.meta.url],
    { cwd: retainedIntent.worktreeRoot, env, detached: true, stdio: "ignore" });
  let spawnError = false;
  child.on("error", () => { spawnError = true; });
  const pid = child.pid;
  let bound = false;
  try {
    if (!pid) return fail("manager-background-supervisor-start");
    const deadline = performance.now() + 4000;
    while (performance.now() < deadline && !spawnError && child.exitCode === null && child.signalCode === null) {
      const frame = readProcessFingerprint(pid);
      if (frame && readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.startsWith("T ")) {
        handoffManagerBackgroundWorker(caller, input, slot, frame);
        bound = true;
        if (hash(readProcessFingerprint(pid)) !== hash(frame) || !child.kill("SIGCONT")) return fail("manager-background-supervisor-release");
        child.unref();
        return readManagerOriginalAttempt(caller, original);
      }
      await wait(10);
    }
    return fail("manager-background-supervisor-start");
  } finally {
    // Only an undispatched supervisor can be cancelled here. The original
    // durable request and any bound custody stay for reconciliation.
    if (!bound && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child.unref();
  }
}

interface BackgroundWorkerRuntime {
  spawnWorker(args: readonly string[], cwd: string): ReturnType<typeof spawn>;
  awaitChild(pid: number): ReturnType<typeof awaitSelectedPiChild>;
}
function selectedBackgroundWorkerRuntime(): BackgroundWorkerRuntime {
  const selected = resolveSelectedPiLaunch();
  if (!selected) return fail("manager-background-selected-host");
  return {
    spawnWorker: (args, cwd) => spawn(selected.entryFile, [SELECTED_JOURNAL_ARGUMENT, ...args], { cwd, env: selectedPiEnvironment(selected, process.env), stdio: "ignore" }),
    awaitChild: pid => awaitSelectedPiChild(selected, pid, true),
  };
}

/** Persistent detached supervisor. Its authority is the exact slot already
 * bound to this process, not the inherited deployment coordinates. The
 * runtime port is trusted test-only injection, never argv, env or tool input. */
export async function runBoundManagerBackground(runtime = selectedBackgroundWorkerRuntime()): Promise<void> {
  const cwd = process.cwd(), env = process.env;
  const { provider, model } = runtimePair(env);
  if (env.PA_TEAM !== role.PA_TEAM || env.PA_MODE !== role.PA_MODE || env.PA_PI_EXECUTION_MODE !== role.PA_PI_EXECUTION_MODE
    || env.PA_REPO !== cwd || env.PA_WORKTREE_ROOT !== cwd || !env.PA_TICKET_ID || !/^[A-Z][A-Z0-9]*-[0-9]{1,12}$/.test(env.PA_TICKET_ID)) return fail("manager-background-launch-context");
  const physical = resolveRepoExecutionPath(undefined, cwd, { allowLinkedWorktreeCwd: true });
  if (physical.worktreeKind !== "linked" || physical.worktreeRoot !== cwd || env.PA_REPO_ROOT !== physical.repoRoot || env.PA_REPO_KEY !== physical.repoKey) return fail("manager-background-launch-context");
  const key = { repoKey: physical.repoKey, repoRoot: physical.repoRoot, gitCommonDir: physical.gitCommonDir, ticket: env.PA_TICKET_ID };
  let slot = observeRetainedRepositoryTicketSlot(key.repoRoot, key.ticket);
  if (!slot.backgroundSupervisor || hash(slot.backgroundSupervisor) !== hash(readProcessFingerprint(process.pid)) || slot.foregroundDispatch
    || slot.deploymentId !== env.PA_DEPLOYMENT_ID || slot.deploymentDirectory !== env.PA_DEPLOYMENT_DIR || slot.foregroundPhase?.worktreeRoot !== cwd) return fail("manager-background-custody");
  const treehouse = new TreehouseClient(), initial = inspectBackgroundPhase(key, slot, treehouse, true);
  const { phase, lease, approved } = initial, deploymentId = slot.deploymentId;
  const primerPath = join(slot.deploymentDirectory, "primer.md"), sessionId = randomUUID();
  writeFileSync(primerPath, "Implement only the assigned single phase using pa_builder_phase. Read the assignment before edits. Make one local commit, run the approved checks, and call handback. Do not seek another phase or approval. Stop and report the first blocker if anything is unverified.\n", { flag: "wx", mode: 0o600 });
  const args = ["--pa-builder-background-worker", "--print", "--mode", "json", "--session-id", sessionId, "--provider", provider, "--model", model,
    "--no-tools", "--no-extensions", "--no-skills", "--no-mcp", "--no-context-files", "--no-prompt-templates", "--no-approve",
    "--extension", new URL("./pi-extension/index.js", import.meta.url).pathname, preparePiPrompt(primerPath)];
  let started = false, terminated = false, timer: ReturnType<typeof setTimeout> | undefined, escalation: ReturnType<typeof setTimeout> | undefined;
  let worker: ReturnType<typeof spawn> | undefined;
  let complete: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  try {
    emitStartedEvent({ deploymentId, team: "builder", mode: "implement", runtime: "pi", binary: "ppa", ticketId: slot.ticket,
      repo: cwd, repoRoot: key.repoRoot, worktreeRoot: cwd, builderAuthority: "manager-background-phase", treehousePath: cwd,
      treehouseLeaseId: lease.leaseId, treehouseLeaseHolder: lease.leaseHolder, branchState: "materialized", branchBaseSha: approved.pair.baseSha,
      branchHeadSha: phase.startSha, ticketSlotId: slot.slotId, repositoryPermit: slot.repositoryPermit,
      note: builderPhaseLaunchNote(deploymentId, phase), provider, models: { team: model }, effectiveTimeoutSeconds: timeoutSeconds });
    started = true;
    slot = advanceManagerBackgroundPhaseDispatch(slot, { state: "dispatching" }, () => {
      readManagerBackgroundRegistry(slot, inspectBackgroundPhase(key, slot, treehouse, true), undefined);
    });
    worker = runtime.spawnWorker(args, cwd);
    const processHandle = worker;
    complete = new Promise((resolve) => {
      processHandle.once("error", () => resolve({ code: null, signal: null }));
      processHandle.once("exit", (code, signal) => resolve({ code, signal }));
    });
    if (!worker.pid) return fail("manager-background-worker-start");
    const gate = await runtime.awaitChild(worker.pid);
    if (!recordPiProcessIdentity(deploymentId, slot.deploymentDirectory, gate.pid)) return fail("manager-background-worker-identity");
    emitPidEvent({ deploymentId, team: "builder", pid: gate.pid });
    slot = advanceManagerBackgroundPhaseDispatch(slot, { state: "child-bound", child: gate.fingerprint, supervisor: gate.supervisor }, () => {
      readManagerBackgroundRegistry(slot, inspectBackgroundPhase(key, slot, treehouse, true), gate.pid);
    });
    gate.release();
    let timedOut = false;
    timer = setTimeout(() => {
      timedOut = true;
      processHandle.kill("SIGTERM");
      escalation = setTimeout(() => { processHandle.kill("SIGKILL"); }, 2000);
    }, timeoutSeconds * 1000);
    const exit = await complete;
    terminated = true;
    if (timedOut || exit.signal !== null || exit.code !== 0) return fail("manager-background-worker-exit");
    slot = advanceManagerBackgroundPhaseDispatch(slot, { state: "exit-observed", child: gate.fingerprint, supervisor: gate.supervisor, exitCode: 0 }, () => {
      readManagerBackgroundRegistry(slot, inspectBackgroundPhase(key, slot, treehouse), gate.pid);
    });
    emitCompletedEvent({ deploymentId, team: "builder", status: "success", summary: "Background worker exited. Phase acceptance and custody release still require reconciliation.", exitCode: 0 });
  } catch (error) {
    if (!terminated && worker) { worker.kill("SIGTERM"); worker.unref(); }
    if (started) emitCompletedEvent({ deploymentId, team: "builder", status: "failed", summary: "Background phase did not establish a successful exit. The original writer slot is retained.", exitCode: 1 });
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (escalation) clearTimeout(escalation);
    cleanupPiPromptArgs(args, slot.deploymentDirectory);
  }
}
