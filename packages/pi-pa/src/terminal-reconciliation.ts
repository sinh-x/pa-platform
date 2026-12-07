import { createHash } from "node:crypto";
import { join } from "node:path";
import { getTicketsDir, inspectTerminalDeployment, inspectTerminalSettlement, queryReadonlyDeploymentStatus, readReviewEvidenceFile,
  reconcileTerminalDeployment, reconcileTerminalSettlement, resolveRepoExecutionPath, TicketStore,
  type TerminalDeploymentInspection, type TerminalDeploymentScope, type TerminalSettlementInspection } from "@pa-platform/pa-core";
import { authenticatePiTicketCaller, type PiTicketContext } from "./ticket-session.js";
import type { PiExtensionModule } from "./pi-extension/index.js";

export const TERMINAL_RECONCILIATION_USAGE = "ppa pi reconcile-terminal --repo KEY --ticket TICKET --deployment-id ID [--apply] [--json]";
export const TERMINAL_SETTLEMENT_USAGE = "ppa pi reconcile-terminal-settlement --repo KEY --ticket TICKET --deployment-id ID [--apply] [--json]";
type Inspection = TerminalDeploymentInspection | TerminalSettlementInspection;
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
const settlementBlocked = (): TerminalSettlementInspection => ({ schemaVersion: "pa-terminal-settlement/v1", outcome: "blocked", cause: "unknown" });
export function inspectPiTerminalReconciliation(request: TerminalReconciliationRequest): TerminalDeploymentInspection {
  try { return inspectTerminalDeployment(scope(request)); } catch { return blocked(); }
}
function inspectPiTerminalSettlement(request: TerminalReconciliationRequest): TerminalSettlementInspection {
  try { return inspectTerminalSettlement(scope(request)); } catch { return settlementBlocked(); }
}
/** Finite public text, no raw errors, paths, process scans or formatter effects. */
export function terminalReconciliationDiagnostic(nativeRequired = false): string {
  return "Deployment reconciliation was not applied.\nCondition: The requested process-release disposition is blocked.\nSource: Native Pi launch evidence and operator confirmation (DEPLOYMENT_RELEASE_UNPROVEN).\nReason: "
    + (nativeRequired ? "Shell and model requests cannot supply authenticated foreground operator consent." : "This route requires terminal history with no recorded PID and exact original-launch proof that Pi never started. Running history or a recorded PID cannot qualify here, even if that process is now absent.")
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
export function terminalSettlementDiagnostic(reason: "proof" | "native" | "cancelled" | "uncertain" = "proof"): string {
  const uncertain = reason === "uncertain";
  const detail = {
    proof: "This route requires terminal history with no recorded PID and native proof that the supervisor and child closed before Pi was dispatched. It does not settle a running deployment with a recorded PID, even if that process is now absent.",
    native: "Shell and model requests cannot supply direct foreground operator confirmation.",
    cancelled: "The operator did not confirm this exact observation. No settlement was requested.",
    uncertain: "A current settlement could not be confirmed after the apply attempt. An earlier effect may have been recorded.",
  }[reason];
  return (uncertain ? "Deployment settlement outcome is unconfirmed. Do not repeat the apply yet." : "Deployment settlement was not recorded by this request.")
    + `\nCondition: ${uncertain ? "The exact native apply needs readback." : "The requested process-release disposition did not start."}`
    + "\nSource: The original selected Pi launcher and authenticated operator confirmation (DEPLOYMENT_RELEASE_UNPROVEN)."
    + `\nReason: ${detail}`
    + "\nCorrection: Ask the operator to inspect the same deployment and ticket. Impact: read-only. Actor: operator. New approval: not required for inspection. Prerequisite: keep the original records and use the same registered repository."
    + "\nResume Action: If native inspection shows an existing disposition, keep it. Request apply only for the confirmed eligible observation with direct foreground confirmation; custody and admission are checked again.";
}
function formatInspection(result: Inspection, json: boolean, settlementReason?: Parameters<typeof terminalSettlementDiagnostic>[0]): string {
  if (result.schemaVersion === "pa-terminal-deployment/v1") return formatTerminalReconciliation(result, json);
  if (json) return JSON.stringify(result);
  if (result.outcome === "blocked") return terminalSettlementDiagnostic(settlementReason);
  return result.outcome === "eligible"
    ? "Native closure proved: the selected supervisor and child were reaped before Pi could run. Inspection has not recorded a release. Next: the operator may confirm this exact observation in the foreground."
    : "Native post-spawn closure is recorded. The original outcome and ticket association are unchanged. Ticket administration still checks other owners; no execution or lease rights are granted.";
}
export function runTerminalReconciliationCommand(args: readonly string[], io = { stdout: (s: string) => process.stdout.write(s), stderr: (s: string) => process.stderr.write(s) }, settlement = false): number {
  const usage = settlement ? TERMINAL_SETTLEMENT_USAGE : TERMINAL_RECONCILIATION_USAGE;
  const refuse = settlement ? settlementBlocked : blocked;
  const diagnostic = (native = false) => settlement ? terminalSettlementDiagnostic(native ? "native" : "proof") : terminalReconciliationDiagnostic(native);
  if (args.length === 1 && args[0] === "--help") {
    io.stdout(`${usage}\nInspection is read-only. --apply is accepted only as direct interactive input in an authenticated foreground rogue-one Pi session, followed by exact native confirmation. ${settlement ? "Only a captured and reaped native startup gate before Pi dispatch can qualify. Legacy and post-dispatch custody are not supported." : "Legacy or attempted-spawn histories remain unknown."}\n`); return 0;
  }
  let request: TerminalReconciliationRequest;
  try { request = parseTerminalReconciliationArgs(args); }
  catch { io.stderr(`${usage}\n${diagnostic()}\n`); return 2; }
  const result = request.apply ? refuse() : settlement ? inspectPiTerminalSettlement(request) : inspectPiTerminalReconciliation(request);
  io.stdout(`${request.apply && !request.json ? diagnostic(true) : formatInspection(result, request.json)}\n`);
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
      if (typeof event.text !== "string") return;
      const match = /^ppa[ \t]+pi[ \t]+reconcile-terminal(-settlement)?(?:\s|$)/.exec(event.text);
      if (!match) return;
      const settlement = Boolean(match[1]);
      const refuse = settlement ? settlementBlocked : blocked;
      const context = rawContext as NativeContext;
      const run = async () => {
        let request: TerminalReconciliationRequest;
        try {
          if (event.text!.length > 1024 || /[^\x20-\x7e\t]/.test(event.text!)) throw Error("usage");
          request = parseTerminalReconciliationArgs(event.text!.split(/[ \t]+/).slice(3));
        } catch { context.ui?.notify(settlement ? terminalSettlementDiagnostic() : terminalReconciliationDiagnostic(), "error"); return; }
        if (pending || closing || event.source !== "interactive" || event.streamingBehavior || event.images?.length) {
          context.ui?.notify(request.json ? JSON.stringify(refuse()) : settlement ? terminalSettlementDiagnostic("native") : terminalReconciliationDiagnostic(true), "error"); return;
        }
        pending = true; let result: Inspection = refuse();
        let settlementReason: Parameters<typeof terminalSettlementDiagnostic>[0];
        try {
          const actor = authenticate(request, context, env);
          const target = scope(request, context.cwd);
          result = settlement ? inspectTerminalSettlement(target) : inspectTerminalDeployment(target);
          if (request.apply && result.outcome !== "blocked" && result.observationDigest) {
            const expected = result.observationDigest;
            const accept = settlement ? "Record only this exact native post-spawn closure" : "Record only this exact native no-start release";
            const subject = settlement ? "Record pre-dispatch closure for" : "Reconcile";
            const choice = await context.ui!.select(`${subject} ${request.deploymentId} / ${request.repo} / ${request.ticket}? Observation ${expected}. Preserve original status and association. No source, ticket content, lease, checkout, approval or launch effects.`, [accept, "Cancel"], { signal: shutdown.signal });
            if (closing || choice !== accept) { result = refuse(); settlementReason = "cancelled"; }
            else {
              const reauthenticate = () => {
                const current = authenticate(request, context, env); if (current !== actor) throw Error("caller drift"); return current;
              };
              if (settlement) {
                settlementReason = "uncertain";
                result = new TicketStore().withWorkflowTransaction(() => reconcileTerminalSettlement(target, expected, reauthenticate));
              } else result = reconcileTerminalDeployment(scope(request, context.cwd), expected, reauthenticate);
            }
          }
        } catch { result = refuse(); }
        finally { pending = false; }
        context.ui?.notify(formatInspection(result, request.json, settlementReason), result.outcome === "blocked" ? "error" : "info");
      };
      if (lifecycle) await lifecycle.trackRegistryAccess(run); else await run();
      return { action: "handled" };
    });
  };
}
export const registerTerminalReconciliationModule = createTerminalReconciliationModule();
