import { Type } from "typebox";
import { workflowReadService, workflowFailure, MAX_WORKFLOW_RECORD_BYTES, JsonWorkflowError, parseWorkflowRequest, type WorkflowReadHost } from "@pa-platform/pa-core";
import { mutatePiWorkflow, piWorkflowReadHost, type PiWorkflowMutation } from "../workflow-host.js";
import type { PiWorkflowContext } from "../workflow-native.js";
import { observePiManagerHandoff } from "../workflow-manager.js";
import type { TreehouseClient } from "../treehouse.js";
import type { PiExtensionModule, PiSessionLifecycle, PiToolDefinition, PiToolResult } from "./index.js";

export interface PiJsonWorkflowOptions { readHost?: WorkflowReadHost; mutate?: typeof mutatePiWorkflow; managerTreehouse?: TreehouseClient }
const denied = () => { throw new JsonWorkflowError("WORKFLOW_CONTRACT"); };
function mutation(input: unknown, tool: "workflow" | "decision"): PiWorkflowMutation | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return denied();
  const r = input as Record<string, unknown>, action = r.action;
  if (typeof action !== "string") return denied();
  const fields: Record<string, string[]> = tool === "workflow" ? { admit: ["producer"], revise: ["revision", "producer"], "request-step": ["revision", "stepId"], reconcile: ["revision", "intentId"] } : { capture: ["revision", "stepId"], recover: ["revision", "decisionId", "subjectSha256"], adopt: ["revision", "subjectSha256"], revoke: ["revision", "decisionId"] };
  if (!Object.hasOwn(fields, action)) {
    if (tool === "workflow" ? ["list", "show", "validate", "preflight", "status", "next", "observe-handoff"].includes(action) : ["show", "verify"].includes(action)) return null;
    return denied();
  }
  const allowed = ["action", ...fields[action]!];
  if (Object.keys(r).length !== allowed.length || Object.keys(r).some(k => !allowed.includes(k))) return denied();
  if (action !== "admit" && (!Number.isSafeInteger(r.revision) || Number(r.revision) < 1)) return denied();
  if (action === "admit" || action === "revise") { if (typeof r.producer !== "string" || !r.producer.length) return denied(); }
  else for (const field of fields[action]!.filter(f => f !== "revision")) if (typeof r[field] !== "string" || !(field === "subjectSha256" ? /^[a-f0-9]{64}$/ : /^[a-z][a-z0-9.-]{0,127}$/).test(r[field] as string)) return denied();
  return r as unknown as PiWorkflowMutation;
}
function tool(name: "workflow" | "decision", options: PiJsonWorkflowOptions, lifecycle?: PiSessionLifecycle): PiToolDefinition {
  return {
    name: `pa_${name}`, label: `PA ${name}`, executionMode: "sequential",
    description: name === "workflow" ? "Read selected/pinned JSON workflows and separate revision, caller and custody diagnostics. Request admission, an immutable same-run producer revision (including approved fresh documents before materialization), or an eligible registered step/SAME-intent reconciliation. New revision bytes need new exact approval. On the pinned Builder Manager route, observe-handoff reads an exact repo/ticket/runId/subjectSha256/decisionId; add worktreeRoot/leaseId/startSha together to also inspect the existing checkout. Observation does not admit execution. No completion, capability or command override." : "Read/verify issued decisions or request exact-subject native foreground capture/revocation. Explicit cancelled-review recovery: action=recover, revision, decisionId and subjectSha256 from current status; preserves the same run/package and requires fresh operator review. A fresh authenticated same-role session can request action=adopt with revision and subjectSha256 when status offers cancelled-review, queue-reconcile or document-continuation; native inactive-owner proof and explicit operator consent are required. Document adoption does not approve bytes or transfer source/check custody; queue-only adoption cannot revise. Never accepts actor, outcome or permission grants.",
    parameters: Type.Object({ request: Type.String({ maxLength: MAX_WORKFLOW_RECORD_BYTES, description: "One strict JSON request document; duplicate keys, unknown fields and byte limits reject." }) }, { additionalProperties: false }),
    execute: async (_id, input, _signal, _update, context) => {
      const run = async (): Promise<PiToolResult> => {
        let result: Record<string, unknown>;
        try {
          if (Object.keys(input).length !== 1 || typeof input.request !== "string" || Buffer.byteLength(input.request) > MAX_WORKFLOW_RECORD_BYTES) return denied();
          const parsed = parseWorkflowRequest(input.request), request = mutation(parsed, name);
          if (request && _signal?.aborted) throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "cancelled-request", "operator");
          if (request) result = await (options.mutate ?? mutatePiWorkflow)(request, context as PiWorkflowContext, _signal);
          else {
            const row = parsed as Record<string, unknown>;
            if (name === "decision") row.action = `decision-${row.action as string}`;
            result = name === "workflow" && row.action === "observe-handoff"
              ? observePiManagerHandoff(row, context as PiWorkflowContext, options.managerTreehouse)
              : workflowReadService(JSON.stringify(row), options.readHost ?? piWorkflowReadHost(context as PiWorkflowContext));
          }
        } catch (error) { result = workflowFailure(error); }
        if (Buffer.byteLength(JSON.stringify(result)) > 50 * 1024) result = workflowFailure(new JsonWorkflowError("WORKFLOW_CONTRACT"));
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: {}, ...(result.ok === true ? {} : { isError: true }) };
      };
      return lifecycle ? lifecycle.trackRegistryAccess(run) : run();
    },
  };
}
export function createJsonWorkflowModule(options: PiJsonWorkflowOptions = {}): PiExtensionModule {
  return (pi, lifecycle) => {
    const lifetime = new AbortController();
    if (lifecycle) lifecycle.addShutdownStep(() => lifetime.abort());
    else pi.on?.("session_shutdown", () => lifetime.abort());
    for (const name of ["workflow", "decision"] as const) {
      const definition = tool(name, options, lifecycle);
      pi.registerTool?.({ ...definition, execute: (id, input, signal, update, context) =>
        definition.execute(id, input, signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal, update, context) });
    }
  };
}
export const registerJsonWorkflowModule = createJsonWorkflowModule();
