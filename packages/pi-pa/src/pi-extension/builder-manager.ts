import { Type } from "typebox";
import { formatBoundedFiveFieldDiagnostic, JsonWorkflowError } from "@pa-platform/pa-core";
import { authenticateManagerCaller, BUILDER_MANAGER_TOOL_NAMES, managerDiagnostic, readManagerTicket } from "../builder-manager.js";
import { inspectManagerBulletins, readManagerDocuments, readManagerSource, screenedText } from "../builder-manager-ordinary.js";
import { createManagerReportOwner, ManagerReportError } from "../builder-manager-report.js";
import { createQuestionTool } from "./question.js";
import { createTodoTool, reconstructTodoState, TodoStore } from "./todo.js";
import { createPaTicketTool } from "./ticket-tool.js";
import { createNativeTicketReportTool } from "./ticket-report-tool.js";
import { authenticatePiOrdinaryReportCaller, type PiTicketContext } from "../ticket-session.js";
import { boundJson } from "./tool-result.js";
import { filterLocalToolResult } from "./local-content-security.js";
import { inspectManagerCheckout, openManagerDirectPhase, readManagerOriginalAttempt, reconcileManagerOriginal, reserveManagerDirectPhase, type ManagerPackageInput, type ManagerPhaseInput } from "../builder-manager-phase.js";
import { accessBuilderPhaseFile, builderPhaseWorkerEffects } from "../builder-phase-worker.js";
import { dispatchManagerBackground } from "../builder-manager-background.js";
import type { PiRuntime, PiToolDefinition, PiToolResult } from "./index.js";

const blocked = (text: string): PiToolResult => ({ content: [{ type: "text", text }], details: {}, isError: true });
const ordinary = (value: unknown): PiToolResult => ({ content: [{ type: "text", text: boundJson(value) }], details: {} });
function ordinaryDiagnostic(action: "bulletin" | "ticket" | "source" | "worksheet", reason: string, owner: string) {
  const headline = action === "worksheet" ? "Manager report result was not verified." : `Manager ${action} operation did not complete.`;
  return `${headline}\n` + formatBoundedFiveFieldDiagnostic({
    condition: `The scoped ${action === "worksheet" ? "report" : action} request could not be confirmed`, source: owner, reason,
    correction: "Inspect the original request with its owner. Impact: read-only. Actor: operator. New approval: not required for inspection. Prerequisite: preserve original evidence and any report already present",
    resumeAction: "Continue only after the owner verifies the original result or corrects the blocker. Reread a report before another edit; do not substitute a new path",
  });
}
function bulletinDiagnostic(result: ReturnType<typeof inspectManagerBulletins>) {
  return ordinaryDiagnostic("bulletin", result.outcome === "blocked" ? `Active bulletins block Builder phase progression (${result.blockers.join(", ").slice(0, 400)})`
    : "The active bulletin store could not be verified; this is not a clear result. Independent inspection and reporting remain available", "PA active bulletin owner");
}

function phaseDiagnostic(error?: unknown) {
  const owner = error instanceof JsonWorkflowError ? error.correctionOwner : undefined;
  const source = owner === "document-owner" ? "Exact published requirements, UAT and phase roster check"
    : owner === "checkout-owner" ? "Ticket-attributed worktree check" : owner === "ticket-capacity-owner" ? "Shared ticket writer check" : "Native Manager phase owner";
  return "Builder Manager phase action was not confirmed. Status remains available.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "The requested action was rejected or its result is unverified", source,
    reason: "The owner could not verify current admission or the original result. A previous effect may still hold the checkout",
    correction: "Ask the owning service to inspect the original request. Impact: read-only. Actor: operator. New approval: not required to inspect. Prerequisite: preserve the checkout and original records",
    resumeAction: "Continue only after the missing admission or original result is established. Do not repeat a commit or check with an unknown result",
  });
}

const delegateUnavailable = "Delegated Builder phase not started. No new writer hold was created.\n" + formatBoundedFiveFieldDiagnostic({
  condition: "The Manager cannot dispatch a delegated phase without the selected bundled Pi",
  source: "Selected Pi background worker launcher",
  reason: "This process could not establish the selected bundled runtime for the supervised worker. Original attempts remain inspectable",
  correction: "Ask the runtime maintainer to verify the installed bundled worker route. Impact: none. Actor: operator. New approval: not required to ask. Prerequisite: preserve any original attempt and checkout",
  resumeAction: "Inspect any original attempt before continuing. A new launch needs its own native admission once the worker route is available",
});

/** Explicit-only: this route never loads canonical source tools, other extensions,
 * or MCP. The TUI session remains a coordination context, not a source grant. */
export default function registerBuilderManager(pi: PiRuntime, authenticate = authenticateManagerCaller, observeAuthentication?: (authenticated: boolean) => void): void {
  if (!pi.on || !pi.registerTool || !pi.setActiveTools) throw new Error(managerDiagnostic("launch"));
  const name = "pa_builder_manager";
  let active = false, busy = false;
  const controller = new AbortController(), report = createManagerReportOwner(), todo = new TodoStore();
  const selected = new Set<string>();
  const allowed = (tool: string) => active && selected.has(tool) && !controller.signal.aborted
    && (pi.getActiveTools?.().includes(tool) ?? true);
  const restoreTodo = (context: unknown) => {
    if (!allowed("todo")) return;
    const session = (context as { sessionManager?: { getBranch?: () => unknown[] } } | undefined)?.sessionManager;
    if (session?.getBranch) reconstructTodoState(todo, session.getBranch());
  };
  pi.on("session_start", (_event, context) => {
    pi.setActiveTools!([]);
    active = false; selected.clear();
    if (controller.signal.aborted) return;
    try { authenticate(context); } catch { observeAuthentication?.(false); return; }
    const registered = pi.getAllTools?.().map(tool => tool.name) ?? [];
    for (const tool of BUILDER_MANAGER_TOOL_NAMES) if (registered.includes(tool)) selected.add(tool);
    pi.setActiveTools!([...selected]);
    active = true;
    observeAuthentication?.(true);
    restoreTodo(context);
  });
  pi.on("session_tree", (_event, context) => {
    if (!active) return;
    try { authenticate(context); restoreTodo(context); } catch { /* No task restore from an unverified session. */ }
  });
  pi.on("session_shutdown", () => { active = false; controller.abort(); report.close(); });
  for (const event of ["session_before_switch", "session_before_fork"]) pi.on(event, () => ({ cancel: true }));
  pi.on("user_bash", () => ({ result: { output: "Shell is unavailable in Builder Manager coordination. No command was run.", exitCode: 1, cancelled: false, truncated: false } }));
  pi.on("tool_call", call => allowed(call.toolName ?? call.name ?? "") ? undefined : { block: true, reason: managerDiagnostic("launch") });
  function registerOrdinary<T extends Record<string, unknown>, D extends Record<string, unknown>>(definition: PiToolDefinition<T, D>) {
    pi.registerTool!({ ...definition, renderResult: undefined, async execute(...args): Promise<PiToolResult> {
      if (!allowed(definition.name) || args[2]?.aborted) return blocked(managerDiagnostic());
      let invoked = false;
      const uncertain = () => blocked(ordinaryDiagnostic("ticket", "The original tool request ran but its result could not be delivered. Read back the original ticket, attachment or session state before retrying", "Selected Manager tool owner"));
      try {
        authenticate(args[4]);
        const input = JSON.stringify(args[1]);
        if (Buffer.byteLength(input) > 64 * 1024 || screenedText(input) !== input) return blocked(managerDiagnostic());
        invoked = true;
        const result = await definition.execute(args[0], args[1], args[2], undefined, args[4]);
        if (!allowed(definition.name) || args[2]?.aborted) return uncertain();
        authenticate(args[4]);
        return filterLocalToolResult(definition.name, result);
      } catch { return invoked ? uncertain() : blocked(managerDiagnostic()); }
    } } as PiToolDefinition<T>);
  }
  registerOrdinary(createQuestionTool());
  registerOrdinary(createTodoTool(todo));
  registerOrdinary(createPaTicketTool({ assertManagerCurrent(context) { authenticate(context); } }));
  registerOrdinary(createNativeTicketReportTool(controller.signal, context => {
    const manager = authenticate(context);
    const { caller } = authenticatePiOrdinaryReportCaller(context as PiTicketContext);
    if (caller.deploymentId !== manager.actor.deploymentId || caller.project !== manager.key.repoKey || caller.ticket !== manager.key.ticket) throw new Error();
    return caller;
  }));
  registerOrdinary({ name: "pa_bulletin", label: "PA Bulletin", description: "Inspect active bulletins before Builder phase work. Clear, blocked and unavailable are distinct; no changes are made.",
    parameters: Type.Object({ action: Type.Literal("list") }, { additionalProperties: false }),
    async execute(_id, input) {
      if (input.action !== "list" || Object.keys(input).length !== 1) return blocked(bulletinDiagnostic({ outcome: "unavailable" }));
      const view = inspectManagerBulletins();
      if (view.outcome === "unavailable") return blocked(bulletinDiagnostic(view));
      return ordinary(view);
    },
  });
  const identifier = Type.String({ pattern: "^[a-z][a-z0-9.-]{0,127}$" }), sha = Type.String({ pattern: "^[a-f0-9]{64}$" });
  const selector = { runId: identifier, subjectSha256: sha, decisionId: identifier };
  const path = Type.String({ maxLength: 240 });
  const original = { deploymentId: Type.String({ pattern: "^d-[a-f0-9]{6}$" }), requestId: identifier };
  const actionSchema = <T extends string>(action: T) => Type.Object({ action: Type.Literal(action) }, { additionalProperties: false });
  pi.registerTool({ name, label: "Builder Manager", executionMode: "sequential",
    description: "Read your exact ticket/status, approved Requirements/UAT references or selected content, attributed checkout, bounded canonical text, or your one HTML report. For report creation use passive HTML with no attributes or external assets; edit with the current digest and one exact text match. These reads and report operations do not start a phase. Check pa_bulletin first. Reserve one exact approved direct phase or delegate to the supervised Builder; inspect or reconcile only the original attempt. Phase read/write works only on assigned paths; commit once and run the approved check batch. No shell, arbitrary launch, merge or checkout return.",
    parameters: Type.Union([
      actionSchema("status"), actionSchema("ticket"), actionSchema("assignment"), actionSchema("commit"), actionSchema("check"), actionSchema("read-checks"),
      actionSchema("report-read"),
      Type.Object({ action: Type.Literal("report-create"), content: Type.String({ maxLength: 24576 }) }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("report-edit"), expectedSha256: sha, oldText: Type.String({ maxLength: 24576 }), newText: Type.String({ maxLength: 24576 }) }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("source-read"), path }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("documents"), ...selector, document: Type.Optional(Type.Union([Type.Literal("requirements"), Type.Literal("uat")])) }, { additionalProperties: false }),
      actionSchema("handback"), actionSchema("read-handback"),
      Type.Object({ action: Type.Literal("attempt"), ...original }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("reconcile"), ...original }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("checkout"), ...selector }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("reserve-direct"), ...selector, requestId: identifier, phaseId: identifier }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("delegate"), ...selector, requestId: identifier, phaseId: identifier }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("read"), path }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("write"), path, expectedSha256: Type.Union([sha, Type.Null()]), content: Type.String({ maxLength: 131072 }) }, { additionalProperties: false }),
    ]),
    async execute(_id, input, signal, _update, context) {
      const content = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });
      if (!allowed(name) || busy || signal?.aborted) return blocked(managerDiagnostic());
      busy = true;
      try {
        const caller = authenticate(context), keys = Object.keys(input).sort().join(",");
        if (input.action === "status" && keys === "action") return content(caller.owner.status(caller.actor));
        if (input.action === "ticket" && keys === "action") {
          try {
            const ticket = readManagerTicket(caller.key);
            return ordinary({ id: ticket.id, project: ticket.project, status: ticket.status, title: screenedText(ticket.title),
              summary: screenedText(ticket.summary ?? ""), executionAdmitted: false });
          } catch { return blocked(ordinaryDiagnostic("ticket", "The associated ticket's current snapshot could not be verified", "Associated PA ticket reader")); }
        }
        if (input.action === "source-read" && keys === "action,path" && typeof input.path === "string") {
          try { return ordinary(readManagerSource(caller, input.path)); }
          catch { return blocked(ordinaryDiagnostic("source", "The path did not resolve to admitted bounded canonical text", "Scoped PA local-source reader")); }
        }
        if (input.action === "documents" && (keys === "action,decisionId,runId,subjectSha256"
          || keys === "action,decisionId,document,runId,subjectSha256" && (input.document === "requirements" || input.document === "uat"))) {
          return ordinary(readManagerDocuments(caller, input as unknown as ManagerPackageInput, input.document as "requirements" | "uat" | undefined));
        }
        if (input.action === "report-read" && keys === "action") return ordinary(report.access(caller, { kind: "read" }));
        if (input.action === "report-create" && keys === "action,content" && typeof input.content === "string") return ordinary(report.access(caller, { kind: "create", content: input.content }));
        if (input.action === "report-edit" && keys === "action,expectedSha256,newText,oldText" && typeof input.expectedSha256 === "string"
          && typeof input.oldText === "string" && typeof input.newText === "string") return ordinary(report.access(caller, {
            kind: "edit", expectedSha256: input.expectedSha256, oldText: input.oldText, newText: input.newText,
          }));
        if (["reserve-direct", "delegate", "write", "commit", "check", "handback"].includes(String(input.action))) {
          if (!allowed("pa_bulletin")) return blocked(ordinaryDiagnostic("bulletin", "The Manager session omitted its bulletin reader; no new phase work was admitted", "Selected Pi tool registry"));
          const bulletin = inspectManagerBulletins();
          if (bulletin.outcome !== "clear") return blocked(bulletinDiagnostic(bulletin));
        }
        if (input.action === "checkout" && keys === "action,decisionId,runId,subjectSha256") {
          const { approved, checkout } = inspectManagerCheckout(caller, input as unknown as ManagerPackageInput);
          return content({ outcome: "attributed-checkout-verified", worktreeRoot: checkout.physical.worktreeRoot, startSha: checkout.snapshot.head,
            phases: approved.roster, executionAdmitted: false });
        }
        if (input.action === "reserve-direct" && keys === "action,decisionId,phaseId,requestId,runId,subjectSha256") {
          return content(reserveManagerDirectPhase(caller, input as unknown as ManagerPhaseInput));
        }
        if (input.action === "delegate" && keys === "action,decisionId,phaseId,requestId,runId,subjectSha256") {
          return content(await dispatchManagerBackground(caller, input as unknown as ManagerPhaseInput));
        }
        if (keys === "action,deploymentId,requestId" && typeof input.deploymentId === "string" && typeof input.requestId === "string") {
          const attempt = { deploymentId: input.deploymentId, requestId: input.requestId };
          if (input.action === "attempt") return content(readManagerOriginalAttempt(caller, attempt));
          if (input.action === "reconcile") return content(reconcileManagerOriginal(caller, attempt));
        }
        const host = openManagerDirectPhase(caller);
        if (input.action === "read" && keys === "action,path" && typeof input.path === "string") return content(accessBuilderPhaseFile(host, input.path));
        if (input.action === "write" && keys === "action,content,expectedSha256,path" && typeof input.path === "string" && typeof input.content === "string"
          && (input.expectedSha256 === null || typeof input.expectedSha256 === "string" && /^[a-f0-9]{64}$/.test(input.expectedSha256))) {
          return content(accessBuilderPhaseFile(host, input.path, { expectedSha256: input.expectedSha256, content: input.content }));
        }
        if (keys !== "action") return blocked(phaseDiagnostic());
        if (input.action === "assignment") return content(host.description());
        if (input.action === "commit") return content(builderPhaseWorkerEffects.commit(host));
        if (input.action === "check") return content(await builderPhaseWorkerEffects.check(host, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal));
        if (input.action === "read-checks") return content(builderPhaseWorkerEffects.readChecks(host));
        if (input.action === "handback" || input.action === "read-handback") return content(builderPhaseWorkerEffects.handback(host, input.action === "handback"));
        return blocked(phaseDiagnostic());
      } catch (error) {
        if (error instanceof ManagerReportError) return blocked(ordinaryDiagnostic("worksheet", error.outcome === "conflict"
          ? "The original report, exact text or current digest did not match. This request did not overwrite the report"
          : error.outcome === "unverified" ? "Report bytes may have changed, but readback was not verified. Further edits are disabled in this factory"
          : "The request did not supply an admitted passive HTML report or the original report's physical destination was not verified", "Own deployment report owner"));
        return blocked(error instanceof JsonWorkflowError && error.gateId === "manager-background-selected-host" ? delegateUnavailable : phaseDiagnostic(error));
      } finally { busy = false; }
    },
  });
}