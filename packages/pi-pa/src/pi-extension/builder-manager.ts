import { Type } from "typebox";
import { formatBoundedFiveFieldDiagnostic, JsonWorkflowError } from "@pa-platform/pa-core";
import { authenticateManagerCaller, managerDiagnostic } from "../builder-manager.js";
import { inspectManagerCheckout, openManagerDirectPhase, readManagerOriginalAttempt, reconcileManagerOriginal, reserveManagerDirectPhase, type ManagerPackageInput, type ManagerPhaseInput } from "../builder-manager-phase.js";
import { accessBuilderPhaseFile, builderPhaseWorkerEffects } from "../builder-phase-worker.js";
import { dispatchManagerBackground } from "../builder-manager-background.js";
import type { PiRuntime } from "./index.js";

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
  const controller = new AbortController();
  pi.on("session_start", (_event, context) => {
    pi.setActiveTools!([]);
    active = false;
    try { authenticate(context); } catch { observeAuthentication?.(false); return; }
    pi.setActiveTools!([name]);
    active = true;
    observeAuthentication?.(true);
  });
  pi.on("session_shutdown", () => { active = false; controller.abort(); });
  for (const event of ["session_before_switch", "session_before_fork"]) pi.on(event, () => ({ cancel: true }));
  pi.on("user_bash", () => ({ result: { output: "Shell is unavailable in Builder Manager coordination. No command was run.", exitCode: 1, cancelled: false, truncated: false } }));
  pi.on("tool_call", call => active && (call.toolName ?? call.name) === name ? undefined : { block: true, reason: managerDiagnostic("launch") });
  const identifier = Type.String({ pattern: "^[a-z][a-z0-9.-]{0,127}$" }), sha = Type.String({ pattern: "^[a-f0-9]{64}$" });
  const selector = { runId: identifier, subjectSha256: sha, decisionId: identifier };
  const path = Type.String({ maxLength: 240 });
  const original = { deploymentId: Type.String({ pattern: "^d-[a-f0-9]{6}$" }), requestId: identifier };
  const actionSchema = <T extends string>(action: T) => Type.Object({ action: Type.Literal(action) }, { additionalProperties: false });
  pi.registerTool({ name, label: "Builder Manager", executionMode: "sequential",
    description: "Inspect coordination status or reuse the exact approved ticket checkout. Reserve one approved direct phase by ordered phase ID and original request ID. Delegate one exact phase to the supervised background Builder. Use attempt to read its durable progress; the Manager remains available while it works. Read or replace assigned text by SHA-256, commit once and run the approved check batch. Inspect or reconcile an original attempt by deployment and request ID; reconciliation never reexecutes it. No shell, launch, merge or checkout return.",
    parameters: Type.Union([
      actionSchema("status"), actionSchema("assignment"), actionSchema("commit"), actionSchema("check"), actionSchema("read-checks"),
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
      const blocked = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });
      if (!active || busy || controller.signal.aborted || signal?.aborted) return blocked(managerDiagnostic());
      busy = true;
      try {
        const caller = authenticate(context), keys = Object.keys(input).sort().join(",");
        if (input.action === "status" && keys === "action") return content(caller.owner.status(caller.actor));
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
        return blocked(error instanceof JsonWorkflowError && error.gateId === "manager-background-selected-host" ? delegateUnavailable : phaseDiagnostic(error));
      } finally { busy = false; }
    },
  });
}