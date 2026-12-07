import { Type } from "typebox";
import { observeWorkspaceConfig } from "@pa-platform/pa-core";
import { verifyNativeEvidenceWorkspace } from "../evidence-workspace.js";
import { authenticatePiEvidenceWorkspaceCaller, evidenceWorkspaceDeployment, type PiTicketContext } from "../ticket-session.js";
import type { PiExtensionModule, PiToolResult } from "./index.js";
import type { WorkspaceDisclosureOwner } from "./workspace-disclosure.js";

export const EVIDENCE_WORKSPACE_TOOL = "pa_evidence_workspace";
type Caller = ReturnType<typeof authenticatePiEvidenceWorkspaceCaller>;
type Result = { status: "unavailable" } | { status: "available"; path: string };
const reply = (result: Result): PiToolResult => ({ content: [{ type: "text", text: JSON.stringify(result) }], details: {} });
export const unavailableWorkspaceResult = () => reply({ status: "unavailable" });

interface Dependencies {
  deployment: typeof evidenceWorkspaceDeployment;
  authenticate: typeof authenticatePiEvidenceWorkspaceCaller;
  config: typeof observeWorkspaceConfig;
  verify: typeof verifyNativeEvidenceWorkspace;
  owner?: WorkspaceDisclosureOwner;
  /** Trusted host composition only. This must cover the whole result route,
   * including later path-bearing arguments, not just the tool card. */
  disclosureCurrent?: (context: PiTicketContext, caller: Caller) => boolean;
}

export function createEvidenceWorkspaceModule(overrides: Partial<Dependencies> = {}): PiExtensionModule {
  const d: Dependencies = { deployment: evidenceWorkspaceDeployment, authenticate: authenticatePiEvidenceWorkspaceCaller,
    config: observeWorkspaceConfig, verify: verifyNativeEvidenceWorkspace, ...overrides };
  return (pi, lifecycle) => {
    const deployment = d.deployment();
    if (!deployment || !pi.on || !pi.registerTool) return;
    let closed = false;
    let binding: { sessionSha256: string; configStamp: string } | undefined;
    const close = () => { closed = true; binding = undefined; };
    if (lifecycle) lifecycle.addShutdownStep(close);
    else pi.on("session_shutdown", close);
    const deliveryAvailable = (context: PiTicketContext, caller: Caller) => d.owner
      ? d.owner.canStage(context.sessionManager?.getSessionId() ?? "") : d.disclosureCurrent?.(context, caller) === true;
    pi.on("session_start", (event, raw) => {
      if (closed || binding || (event as { reason?: string })?.reason !== "startup" || !(d.owner || d.disclosureCurrent)) return;
      try {
        const caller = d.authenticate(raw as PiTicketContext);
        if (caller.deploymentId === deployment) binding = { sessionSha256: caller.sessionSha256, configStamp: d.config().stamp };
      } catch { /* No exact startup proof; never adopt another session or config on lookup. */ }
    });
    pi.registerTool({
      name: EVIDENCE_WORKSPACE_TOOL, label: "PA Evidence Workspace", executionMode: "sequential",
      description: "Look up the verified evidence workspace of the current PA repository. No arguments. Returns a path only on a qualified native Pi route, otherwise unavailable. This does not grant file access; use existing file policy for any read.",
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: async (id, input, signal, _update, raw) => {
        try {
          if (closed || signal?.aborted || !binding || !input || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) || Reflect.ownKeys(input).length) return unavailableWorkspaceResult();
          const context = raw as PiTicketContext;
          const matches = (caller: Caller) => caller.deploymentId === deployment && caller.sessionSha256 === binding?.sessionSha256;
          const before = d.authenticate(context);
          if (!matches(before) || !deliveryAvailable(context, before)) return unavailableWorkspaceResult();
          const scope = { ...before, configStamp: binding.configStamp };
          const verified = d.verify(scope, { config: d.config });
          if (!verified) return unavailableWorkspaceResult();
          const after = d.authenticate(context);
          if (!matches(after) || !deliveryAvailable(context, after) || signal?.aborted || closed) return unavailableWorkspaceResult();
          if (d.owner) {
            const session = context.sessionManager?.getSessionId();
            if (session) d.owner.stage({ session, id, path: verified.path, current: () => {
              if (closed) return false;
              const caller = d.authenticate(context);
              return matches(caller) && d.verify(scope, { config: d.config })?.stamp === verified.stamp;
            } });
            // All general-purpose Pi sinks receive only this projection. The
            // selected model boundary supplies the full result on an exact call.
            return unavailableWorkspaceResult();
          }
          return reply({ status: "available", path: verified.path });
        } catch { return unavailableWorkspaceResult(); }
      },
    });
  };
}

export const registerEvidenceWorkspaceModule = createEvidenceWorkspaceModule();
