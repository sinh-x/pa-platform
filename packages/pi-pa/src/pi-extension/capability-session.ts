import { realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { assertNoSensitiveMatch, capabilityToolSelected, getAiUsageDir, getConfigDir, getDeploymentEvents, isModeCapabilitySession, ModeCapabilityError, readArtifactFile, selectedCapabilityTools } from "@pa-platform/pa-core";
import { authenticatePiDocumentCaller, authenticatePiDocumentPlanObserver, DOCUMENT_INTERACTIONS_SESSION_VERSION, DOCUMENT_SESSION_VERSIONS, type PiDocumentCaller } from "../document-session.js";
import { authenticatePiTicketCaller } from "../ticket-session.js";
import type { PiWorkflowContext } from "../workflow-native.js";
import type { PiExtensionModule, PiToolCall, PiToolDefinition } from "./index.js";
import { createPaCapabilitiesTool } from "./capability-tool.js";
import { assertSelectedResourceRead, isSelectedResourceRead } from "./selected-resource-read.js";
import { createTicketBranchTool } from "./ticket-branch-tool.js";
import { createPaTicketIntakeTool, ticketIntakeFailure } from "./ticket-intake-tool.js";
import { createTicketReportTool } from "./ticket-report-tool.js";
import { createTicketStatusTool } from "./ticket-status-tool.js";
import { createPublicWebTool } from "./web-read-tool.js";

function retainedSessionToolAllowed(call: PiToolCall, repoRoot?: string, interactionsProfile = false): boolean {
  const name = call.toolName ?? call.name ?? "";
  if (interactionsProfile && ["pa_ticket_intake", "pa_capabilities"].includes(name)) return true;
  if (name === "read") return guardedDocumentReadAllowed(call, repoRoot);
  return ["pa_ticket", "pa_bulletin", "pa_registry", "pa_status", "pa_template", "question", "todo"].includes(name);
}

export function guardedDocumentReadAllowed(call: PiToolCall, repoRoot?: string): boolean {
  if (repoRoot && typeof call.input.path === "string") {
    try {
      const selected = call.input.path;
      const path = realpathSync(isAbsolute(selected) ? selected : resolve(repoRoot, selected));
      const roots = [repoRoot, join(getAiUsageDir(), "agent-teams/requirements/artifacts")];
      try { roots.push(realpathSync(getConfigDir())); } catch { /* optional instructions root */ }
      if (!roots.some(root => path.startsWith(`${root}/`))) return false;
      assertNoSensitiveMatch("path", path);
      assertNoSensitiveMatch("filename", path.split("/").at(-1)!);
      const bytes = readArtifactFile(path, 8 * 1024 * 1024, "ARTIFACT_STALE");
      assertNoSensitiveMatch("content", bytes.toString("utf8"));
      return true;
    } catch { return false; }
  }
  return false;
}

/** Capture native route once; later environment edits cannot turn off the guard. */
export function documentToolDeployment(): string | undefined {
  const id = process.env.PA_DEPLOYMENT_ID;
  return id && getDeploymentEvents(id).some(event => event.event === "started" && DOCUMENT_SESSION_VERSIONS.some(version => version === event.note)) ? id : undefined;
}
export function policyDocumentDeployment(): string | undefined {
  const id = process.env.PA_DEPLOYMENT_ID;
  return id && getDeploymentEvents(id).some(event => event.event === "started" && isModeCapabilitySession(event.note)) ? id : undefined;
}

export function assertNativeDocumentTool(deploymentId: string, call: PiToolCall, context: PiWorkflowContext, originalReadCaller?: PiDocumentCaller): void {
  // The native ticket service owns every write check; tool selection is not a grant.
  if ((call.toolName ?? call.name) === "pa_ticket") {
    if (authenticatePiTicketCaller(context).deploymentId !== deploymentId) throw new ModeCapabilityError("CAPABILITY_BINDING");
    return;
  }
  const caller = authenticatePiDocumentCaller(context);
  if (caller.deploymentId !== deploymentId) throw new ModeCapabilityError("CAPABILITY_BINDING");
  if (caller.capabilities) return assertPolicyDocumentTool(deploymentId, call, context, originalReadCaller);
  if (!retainedSessionToolAllowed(call, caller.repoRoot, caller.profile === DOCUMENT_INTERACTIONS_SESSION_VERSION)) throw new ModeCapabilityError("CAPABILITY_OMITTED");
}

export function assertPolicyDocumentTool(deploymentId: string, call: PiToolCall, context: PiWorkflowContext, originalReadCaller?: PiDocumentCaller): void {
  const name = call.toolName ?? call.name ?? "";
  if (name === "pa_ticket") {
    if (authenticatePiTicketCaller(context).deploymentId !== deploymentId) throw new ModeCapabilityError("CAPABILITY_BINDING");
    return;
  }
  const caller = name === "pa_ticket_branch" ? authenticatePiDocumentPlanObserver(context) : authenticatePiDocumentCaller(context);
  if (caller.deploymentId !== deploymentId || !caller.capabilities) throw new ModeCapabilityError("CAPABILITY_BINDING");
  if (!capabilityToolSelected(caller.capabilities.policy, name)) throw new ModeCapabilityError("CAPABILITY_OMITTED");
  if (name === "read" && isSelectedResourceRead(call.input)) {
    if (!originalReadCaller) throw new ModeCapabilityError("CAPABILITY_BINDING");
    assertSelectedResourceRead(originalReadCaller, call.input, context);
  } else if (name === "read" && !caller.capabilities.policy.allow.includes("ordinary.read") && !guardedDocumentReadAllowed(call, caller.repoRoot)) throw new ModeCapabilityError("CAPABILITY_BINDING");
}

/** Selected session infrastructure. Retired document tools and commands have no registration path. */
export const registerCapabilitySessionModule: PiExtensionModule = (pi, lifecycle) => {
  const lifetime = new AbortController();
  if (lifecycle) lifecycle.addShutdownStep(() => { lifetime.abort(); });
  else pi.on?.("session_shutdown", () => { lifetime.abort(); });
  const policyDeploymentId = policyDocumentDeployment();
  let originalReadCaller: PiDocumentCaller | undefined;
  const exposePolicy = (context: unknown) => {
    if (!policyDeploymentId) return;
    try {
      const caller = authenticatePiDocumentCaller(context as PiWorkflowContext);
      if (caller.deploymentId !== policyDeploymentId || !caller.capabilities || !pi.setActiveTools) throw new ModeCapabilityError("CAPABILITY_BINDING");
      const infrastructure = pi.getAllTools?.().some(tool => tool.name === "pa_ticket") ? ["pa_ticket"] : [];
      pi.setActiveTools([...new Set([...selectedCapabilityTools(caller.capabilities.policy), ...infrastructure])]);
    } catch (error) { pi.setActiveTools?.([]); throw error; }
  };
  pi.on?.("before_agent_start", (_event, context) => exposePolicy(context));
  pi.on?.("session_start", (_event: unknown, rawContext: unknown) => {
    let caller: PiDocumentCaller;
    try { caller = authenticatePiDocumentCaller(rawContext as PiWorkflowContext); } catch { if (policyDeploymentId) pi.setActiveTools?.([]); return; }
    originalReadCaller ??= caller;
    const interactionsProfile = caller.profile === DOCUMENT_INTERACTIONS_SESSION_VERSION;
    const tools: PiToolDefinition[] = [];
    if (caller.capabilities) {
      const selected = (name: string) => capabilityToolSelected(caller.capabilities!.policy, name);
      if (selected("pa_ticket_status")) tools.push(createTicketStatusTool(caller.identitySha256));
      if (selected("pa_ticket_report")) tools.push(createTicketReportTool(caller, lifetime.signal));
      if (selected("pa_ticket_branch")) tools.push(createTicketBranchTool(caller, lifetime.signal));
      if (caller.sessionId && selected("pa_web_read")) tools.push(createPublicWebTool(caller.deploymentId, caller.sessionId, lifecycle));
    }
    if (interactionsProfile || caller.capabilities) {
      tools.push(createPaTicketIntakeTool(caller.identitySha256));
      const identity = caller.identitySha256;
      tools.push(createPaCapabilitiesTool(context => {
        const current = authenticatePiDocumentCaller(context as PiWorkflowContext);
        return current.identitySha256 === identity && (current.profile === DOCUMENT_INTERACTIONS_SESSION_VERSION
          || (isModeCapabilitySession(current.profile) && !!current.capabilities && capabilityToolSelected(current.capabilities.policy, "pa_capabilities")));
      }));
    }
    for (const tool of tools) {
      if (caller.capabilities && !capabilityToolSelected(caller.capabilities.policy, tool.name)) continue;
      pi.registerTool?.({ ...tool, execute: async (...args) => {
        const run = () => {
          if (policyDeploymentId) assertPolicyDocumentTool(policyDeploymentId, { toolName: tool.name, input: args[1] }, args[4] as PiWorkflowContext);
          return tool.execute(...args);
        };
        try { return await (lifecycle ? lifecycle.trackRegistryAccess(run) : run()); }
        catch (error) {
          if (tool.name === "pa_ticket_intake") return ticketIntakeFailure(error);
          throw error;
        }
      } });
    }
    exposePolicy(rawContext);
  });
  pi.on?.("tool_call", (event: unknown, rawContext: unknown) => {
    if (policyDeploymentId) {
      try { assertPolicyDocumentTool(policyDeploymentId, event as PiToolCall, rawContext as PiWorkflowContext, originalReadCaller); return; }
      catch (error) { return { block: true, reason: error instanceof ModeCapabilityError ? error.message : new ModeCapabilityError("CAPABILITY_BINDING").message }; }
    }
    const id = process.env.PA_DEPLOYMENT_ID;
    if (!id || !["requirements", "analyst"].includes(process.env.PA_TEAM ?? "") || process.env.PA_MODE !== "analyze") return;
    const starts = getDeploymentEvents(id).filter(e => e.event === "started");
    if (!starts.some(e => DOCUMENT_SESSION_VERSIONS.some(version => version === e.note))) return;
    let caller: PiDocumentCaller;
    try { caller = authenticatePiDocumentCaller(rawContext as PiWorkflowContext); }
    catch { return { block: true, reason: "Native session identity is unproven; no source or resource access is granted." }; }
    return retainedSessionToolAllowed(event as PiToolCall, (rawContext as PiWorkflowContext).cwd, caller.profile === DOCUMENT_INTERACTIONS_SESSION_VERSION) ? undefined : { block: true, reason: new ModeCapabilityError("CAPABILITY_OMITTED").message };
  });
};
