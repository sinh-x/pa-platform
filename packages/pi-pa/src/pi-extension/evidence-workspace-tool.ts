import { Type } from "typebox";
import { observeWorkspaceConfig } from "@pa-platform/pa-core";
import { verifyNativeEvidenceWorkspace } from "../evidence-workspace.js";
import { authenticatePiEvidenceWorkspaceCaller, evidenceWorkspaceDeployment, type PiTicketContext } from "../ticket-session.js";
import type { PiExtensionModule, PiToolResult } from "./index.js";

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
    pi.on("session_start", (event, raw) => {
      if (closed || binding || (event as { reason?: string })?.reason !== "startup" || !d.disclosureCurrent) return;
      try {
        const caller = d.authenticate(raw as PiTicketContext);
        if (caller.deploymentId === deployment) binding = { sessionSha256: caller.sessionSha256, configStamp: d.config().stamp };
      } catch { /* No exact startup proof; never adopt another session or config on lookup. */ }
    });
    pi.registerTool({
      name: EVIDENCE_WORKSPACE_TOOL, label: "PA Evidence Workspace", executionMode: "sequential",
      description: "Look up the verified evidence workspace of the current PA repository. No arguments. Returns a path only on a qualified native Pi route, otherwise unavailable. This does not grant file access; use existing file policy for any read.",
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: async (_id, input, signal, _update, raw) => {
        try {
          if (closed || signal?.aborted || !binding || !d.disclosureCurrent || !input || Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length) return unavailableWorkspaceResult();
          const context = raw as PiTicketContext;
          const matches = (caller: Caller) => caller.deploymentId === deployment && caller.sessionSha256 === binding?.sessionSha256;
          const before = d.authenticate(context);
          if (!matches(before) || d.disclosureCurrent(context, before) !== true) return unavailableWorkspaceResult();
          const verified = d.verify({ ...before, configStamp: binding.configStamp }, { config: d.config });
          if (!verified) return unavailableWorkspaceResult();
          const after = d.authenticate(context);
          if (!matches(after) || d.disclosureCurrent(context, after) !== true || signal?.aborted || closed) return unavailableWorkspaceResult();
          return reply({ status: "available", path: verified.path });
        } catch { return unavailableWorkspaceResult(); }
      },
    });
  };
}

// No production host currently owns all capture/diagnostic/export boundaries
// for path-bearing results and later calls. Do not wire an allow route until
// the exact bundled host establishes that custody. No CLI/env override.
export const registerEvidenceWorkspaceModule = createEvidenceWorkspaceModule();
