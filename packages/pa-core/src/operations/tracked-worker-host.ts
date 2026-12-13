import { fork } from "node:child_process";
import { isTeamBlocked } from "../bulletins/guard.js";
import { BulletinStore } from "../bulletins/store.js";
import { resolveRepositoryAdmissionEvidence } from "../deploy/repository-admission.js";
import { runTrackedSession, type TrackedRuntime } from "../deploy/tracked-run.js";
import { observeImplementIntent, type ImplementIntent } from "../registry/tracked-implement.js";
import { markWorkerDispatching, markWorkerFinished, markWorkerNotDispatched, markWorkerStarted, readWorkerObservation } from "../registry/tracked-worker-observation.js";
import { queryReadonlyDeploymentStatuses } from "../registry/index.js";
import { resolveRepoExecutionPath } from "../repos.js";
import { assertNoSensitiveMatch } from "../sensitive-patterns.js";
import { validateBranchNameForTicket } from "../tickets/git-validation.js";
import { statusVersion } from "../tickets/status-intent.js";
import { TicketStore } from "../tickets/store.js";
import { assertImplementStartTarget } from "./tracked-implement-target.js";
import { requestTrackedImplement, type ImplementAssignment, type TrackedImplementAdapter } from "./tracked-implement.js";
import { replyContract, workerRunner } from "./tracked-worker-output.js";

/** Do not switch branches, acquire leases or treat an existing managed hold as
 * ordinary tracked authority. Absence of observed conflicts is not isolation. */
function admitWorker(i: ImplementIntent, ownChild?: string) {
  const loc = resolveRepoExecutionPath(undefined, i.checkout, { allowLinkedWorktreeCwd: true });
  if (loc.repoKey !== i.project || loc.worktreeRoot !== i.checkout || (loc.repo.featureBranchPattern && !validateBranchNameForTicket(i.branch, i.ticket, loc.repo.featureBranchPattern))) throw new Error("worker-target-mismatch");
  const ticket = new TicketStore(undefined, {}, false).get(i.ticket);
  if (!ticket || ticket.project !== i.project || statusVersion(ticket) !== i.ticketVersion || !["pending-implementation", "implementing"].includes(ticket.status)) throw new Error("worker-ticket-mismatch");
  if (isTeamBlocked("builder", new BulletinStore(undefined, false)).blocked) throw new Error("worker-bulletin");
  if (queryReadonlyDeploymentStatuses(true).some(s => s.deploy_id !== i.parent && s.deploy_id !== ownChild && ["running", "unknown"].includes(s.status)
    && (s.repo === loc.worktreeRoot || s.worktree_root === loc.worktreeRoot || s.treehouse_path === loc.worktreeRoot))) throw new Error("worker-target-busy");
  resolveRepositoryAdmissionEvidence({ team: "builder", mode: "implement", canonicalRepoKey: i.project, canonicalRepoRoot: loc.repoRoot,
    worktreeRoot: i.checkout, runtime: i.runtime, plainInteractive: true, background: true });
  assertImplementStartTarget(loc.repoRoot, i);
}

/** Fixed adapter-side supervisor entry. It must independently resolve a live
 * Manager ancestor and win the original reservation. IPC is not admission.
 * It keeps running after the Manager CLI has received its startup response. */
export function serveTrackedWorker(runtime: TrackedRuntime): void {
  if (!process.send || !process.connected) throw new Error("worker-ipc-required");
  process.once("message", async (message: ImplementAssignment) => {
    let response: unknown;
    try {
      const adapter: TrackedImplementAdapter = {
        runtime: runtime.runtime, admit: i => admitWorker(i), observe: readWorkerObservation,
        async launch(receipt, intent, assignment) {
          const objective = `${replyContract}\nAssignment: ${JSON.stringify(assignment)}`;
          assertNoSensitiveMatch("content", objective);
          let acknowledge!: () => void;
          const dispatch = new Promise<void>(resolve => { acknowledge = resolve; });
          const run = workerRunner(receipt, () => {
            if (observeImplementIntent(intent)?.child !== receipt.child) throw new Error("worker-intent-mismatch");
            admitWorker(intent, receipt.child);
            markWorkerDispatching(receipt, intent);
          }, pid => { markWorkerStarted(receipt, intent, pid); acknowledge(); }, result => markWorkerFinished(receipt, intent, result));
          const headless: TrackedRuntime = { ...runtime, command(launch) {
            const command = runtime.command(launch);
            return { ...command, args: ["--print", ...command.args] };
          } };
          // No shell, foreground run, argument passthrough or runtime substitution.
          const completed = runTrackedSession(["--team", "builder", "--mode", "implement", "--ticket", intent.ticket, "--objective", objective], headless,
            { cwd: intent.checkout, io: { stdout() {}, stderr() {} }, reservedWorker: { child: receipt.child, intent, run } });
          await Promise.race([dispatch, completed.then(code => { if (code !== 0) markWorkerNotDispatched(receipt); }, () => markWorkerNotDispatched(receipt))]);
        },
      };
      response = { ok: true, result: await requestTrackedImplement(message, adapter) };
    } catch { response = { ok: false }; }
    if (process.connected) process.send!(response, () => { if (process.connected) process.disconnect(); });
  });
}

/** One short-lived CLI request. Never wait for the agent's work, and never
 * kill/reissue a possibly started worker when delivery is ambiguous. */
export function dispatchTrackedWorker(entry: URL, assignment: ImplementAssignment): Promise<unknown> {
  const supervisor = fork(entry, [], { detached: true, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (response?: { ok?: boolean; result?: unknown }) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (supervisor.connected) supervisor.disconnect();
      supervisor.unref();
      if (response?.ok === true) resolve(response.result); else reject(new Error("worker-dispatch-unverified"));
    };
    const timer = setTimeout(done, 15000);
    supervisor.once("message", done); supervisor.once("error", () => done()); supervisor.once("exit", () => done());
    supervisor.send(assignment, err => { if (err) done(); });
  });
}
