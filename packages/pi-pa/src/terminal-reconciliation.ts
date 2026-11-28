import { createHash } from "node:crypto";
import { join } from "node:path";
import { getTicketsDir, inspectTerminalDeployment, queryReadonlyDeploymentStatus, readReviewEvidenceFile, reconcileTerminalDeployment,
  resolveRepoExecutionPath, type TerminalDeploymentInspection, type TerminalDeploymentScope } from "@pa-platform/pa-core";
import { authenticatePiTicketCaller, type PiTicketContext } from "./ticket-session.js";
import type { PiExtensionModule } from "./pi-extension/index.js";

export const TERMINAL_RECONCILIATION_USAGE = "ppa pi reconcile-terminal --repo KEY --ticket TICKET --deployment-id ID [--apply] [--json]";
export interface TerminalReconciliationRequest { repo: string; ticket: string; deploymentId: string; apply: boolean; json: boolean }
export function parseTerminalReconciliationArgs(args: readonly string[]): TerminalReconciliationRequest {
  if (args.length < 6 || args.length > 8) throw Error("usage");
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (!["--repo", "--ticket", "--deployment-id", "--apply", "--json"].includes(key) || values.has(key)) throw Error("usage");
    if (key === "--apply" || key === "--json") values.set(key, "true");
    else { const value = args[++i]; if (!value || value.startsWith("-")) throw Error("usage"); values.set(key, value); }
  }
  const repo = values.get("--repo") ?? "", ticket = values.get("--ticket") ?? "", deploymentId = values.get("--deployment-id") ?? "";
  if (!/^[a-z][a-z0-9._-]{0,127}$/.test(repo) || !/^[A-Z][A-Z0-9]*-[0-9]{1,12}$/.test(ticket) || ticket.length > 64 || !/^d-[a-f0-9]{6}$/.test(deploymentId)) throw Error("usage");
  return { repo, ticket, deploymentId, apply: values.has("--apply"), json: values.has("--json") };
}
function scope(request: TerminalReconciliationRequest, cwd = process.cwd()): TerminalDeploymentScope {
  // Arguments are locators only. Resolve registered canonical identity separately
  // from the runtime checkout, and establish the target's actual project.
  parseTerminalReconciliationArgs(["--repo", request.repo, "--ticket", request.ticket, "--deployment-id", request.deploymentId]);
  const repository = resolveRepoExecutionPath(undefined, cwd, { allowLinkedWorktreeCwd: true });
  if (repository.repoKey !== request.repo) throw Error("identity");
  const bytes = readReviewEvidenceFile(join(getTicketsDir(), `${request.ticket}.json`), 1_048_576, "terminal reconciliation ticket");
  const ticket = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as { id?: string; project?: string };
  if (ticket.id !== request.ticket || ticket.project !== request.repo) throw Error("identity");
  return { deploymentId: request.deploymentId, ticket: request.ticket, repoRoot: repository.repoRoot };
}
const blocked = (): TerminalDeploymentInspection => ({ schemaVersion: "pa-terminal-deployment/v1", outcome: "blocked", cause: "unknown" });
export function inspectPiTerminalReconciliation(request: TerminalReconciliationRequest): TerminalDeploymentInspection {
  try { return inspectTerminalDeployment(scope(request)); } catch { return blocked(); }
}
/** Finite public text, no raw errors, paths, process scans or formatter effects. */
export function terminalReconciliationDiagnostic(nativeRequired = false): string {
  return "Deployment reconciliation was not applied.\nCondition: The requested process-release disposition is blocked.\nSource: Native Pi launch evidence and operator confirmation (DEPLOYMENT_RELEASE_UNPROVEN).\nReason: "
    + (nativeRequired ? "Shell and model requests cannot supply authenticated foreground operator consent." : "An exact original-launch no-start proof is unavailable or conflicts with current records; terminal labels and missing PIDs do not prove release.")
    + "\nCorrection: Ask the runtime operator to inspect this same deployment. Impact: read-only. Actor: operator. New approval: not required for inspection; reconciliation requires native confirmation. Prerequisite: preserve original records; historical proof cannot be backfilled."
    + "\nResume Action: Reconcile only after native evidence establishes eligibility and the operator confirms the exact observation. Ticket writes recheck custody; no launch, lease return, execution or workflow approval is granted.";
}
export function formatTerminalReconciliation(result: TerminalDeploymentInspection, json: boolean): string {
  if (json) return JSON.stringify(result);
  if (result.outcome === "blocked") return terminalReconciliationDiagnostic();
  return result.outcome === "eligible"
    ? "No-start proof found. Inspection is read-only; process release has not been reconciled. Next: the operator may request native foreground confirmation for this exact tuple."
    : "Native no-start release is recorded. Original deployment outcome and ticket association are unchanged. Ticket administration still rechecks all other owners; no execution or lease rights are granted.";
}
export function runTerminalReconciliationCommand(args: readonly string[], io = { stdout: (s: string) => process.stdout.write(s), stderr: (s: string) => process.stderr.write(s) }): number {
  if (args.length === 1 && args[0] === "--help") {
    io.stdout(`${TERMINAL_RECONCILIATION_USAGE}\nInspection is read-only. --apply is accepted only as direct interactive input in an authenticated foreground rogue-one Pi session, followed by exact native confirmation. Legacy or attempted-spawn histories remain unknown.\n`); return 0;
  }
  let request: TerminalReconciliationRequest;
  try { request = parseTerminalReconciliationArgs(args); }
  catch { io.stderr(`${TERMINAL_RECONCILIATION_USAGE}\n${terminalReconciliationDiagnostic()}\n`); return 2; }
  const result = request.apply ? blocked() : inspectPiTerminalReconciliation(request);
  io.stdout(`${request.apply && !request.json ? terminalReconciliationDiagnostic(true) : formatTerminalReconciliation(result, request.json)}\n`);
  return result.outcome === "blocked" ? 1 : 0;
}
interface NativeContext extends PiTicketContext {
  isIdle?(): boolean;
  ui?: { select(title: string, choices: string[], options?: { signal?: AbortSignal }): Promise<string | undefined>; notify(text: string, kind: "info" | "error"): void };
}
function authenticate(request: TerminalReconciliationRequest, context: NativeContext, env: NodeJS.ProcessEnv): string {
  const caller = authenticatePiTicketCaller(context, env);
  if (context.mode !== "tui" || context.isIdle?.() !== true || !context.ui?.select || !context.ui.notify || env.PA_PI_EXECUTION_MODE !== "foreground"
    || caller.team !== "rogue-one" || caller.mode !== "rogue-one" || caller.repoKey !== request.repo
    || queryReadonlyDeploymentStatus(caller.deploymentId, true)?.pid !== process.pid) throw Error("native caller");
  // Re-resolve canonical/project identity on every check, including under CAS.
  const target = scope(request, context.cwd);
  return createHash("sha256").update(JSON.stringify({ caller, target })).digest("hex");
}
/** Input origin is native runtime authority. Shell, RPC, tools, prompts and
 * extension-generated inputs cannot confirm. No mutation is exposed as a tool.
 */
export function createTerminalReconciliationModule(options: { env?: NodeJS.ProcessEnv } = {}): PiExtensionModule {
  return (pi, lifecycle) => {
    const env = { ...(options.env ?? process.env) }; let pending = false, closing = false;
    const shutdown = new AbortController(); lifecycle?.addShutdownStep(() => { closing = true; shutdown.abort(); });
    pi.on?.("input", async (raw, rawContext) => {
      const event = raw as { text?: string; source?: string; streamingBehavior?: string; images?: unknown[] };
      if (typeof event.text !== "string" || !/^ppa[ \t]+pi[ \t]+reconcile-terminal(?:\s|$)/.test(event.text)) return;
      const context = rawContext as NativeContext;
      const run = async () => {
        let request: TerminalReconciliationRequest;
        try {
          if (event.text!.length > 1024 || /[^\x20-\x7e\t]/.test(event.text!)) throw Error("usage");
          request = parseTerminalReconciliationArgs(event.text!.split(/[ \t]+/).slice(3));
        } catch { context.ui?.notify(terminalReconciliationDiagnostic(), "error"); return; }
        if (pending || closing || event.source !== "interactive" || event.streamingBehavior || event.images?.length) {
          context.ui?.notify(request.json ? JSON.stringify(blocked()) : terminalReconciliationDiagnostic(true), "error"); return;
        }
        pending = true; let result = blocked();
        try {
          const actor = authenticate(request, context, env);
          result = inspectTerminalDeployment(scope(request, context.cwd));
          if (request.apply && result.outcome !== "blocked" && result.observationDigest) {
            const expected = result.observationDigest;
            const accept = "Record only this exact native no-start release";
            const choice = await context.ui!.select(`Reconcile ${request.deploymentId} / ${request.repo} / ${request.ticket}? Observation ${expected}. Preserve original status and association. No source, ticket content, lease, checkout, approval or launch effects.`, [accept, "Cancel"], { signal: shutdown.signal });
            if (closing || choice !== accept) result = blocked();
            else result = reconcileTerminalDeployment(scope(request, context.cwd), expected, () => {
              const current = authenticate(request, context, env); if (current !== actor) throw Error("caller drift"); return current;
            });
          }
        } catch { result = blocked(); }
        finally { pending = false; }
        context.ui?.notify(formatTerminalReconciliation(result, request.json), result.outcome === "blocked" ? "error" : "info");
      };
      if (lifecycle) await lifecycle.trackRegistryAccess(run); else await run();
      return { action: "handled" };
    });
  };
}
export const registerTerminalReconciliationModule = createTerminalReconciliationModule();
