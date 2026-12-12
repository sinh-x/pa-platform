import { Type, type TSchema } from "typebox";
import { BUILDER_WRITER_ACTIONS, REPOSITORY_WRITE_GUARD_ENV, delegateImplement, runBuilderWriter, type BuilderWriterAction } from "@pa-platform/pa-core";
import { piBuilderCapabilities } from "../profile.js";
import { BulletinStore, capabilityToolSelected, closeDb, getDeploymentEvents, hasModeResources, ModeCapabilityError, queryDeploymentStatus, queryDeploymentStatuses, SourceContentSecurityError } from "@pa-platform/pa-core";
import { authenticatePiReadonlyDocumentCaller, type PiDocumentCaller } from "../document-session.js";
import { assertSelectedResourceRead, createSelectedResourceReadTool, isSelectedResourceRead } from "./selected-resource-read.js";
import { interceptToolCall } from "./safety.js";
export { interceptToolCall } from "./safety.js";
import { auditPiValueFromEnvironment } from "../diagnostics.js";
import { configurePiRegistryBinding } from "../native-host.js";
import { writePiTerminalStatus } from "../terminal-status.js";
import { boundJson } from "./tool-result.js";
import { createPaTicketTool } from "./ticket-tool.js";
import { ticketIntakeFailure } from "./ticket-intake-tool.js";
import { registerAdvisoryModule } from "./advisory.js";
import { registerOperationModule } from "./operation-tool.js";
import { registerTemplateModule } from "./template-tool.js";
import { registerJsonWorkflowModule } from "./workflow.js";
import { isManagerObservationLaunch, MANAGER_OBSERVATION_TOOLS } from "../workflow-manager.js";
import { registerCapabilitySessionModule, documentToolDeployment, policyDocumentDeployment, assertNativeDocumentTool } from "./capability-session.js";
import { registerOrdinaryReportModule } from "./ordinary-report-tool.js";
import { EVIDENCE_WORKSPACE_TOOL, unavailableWorkspaceResult } from "./evidence-workspace-tool.js";
export { createEvidenceWorkspaceModule } from "./evidence-workspace-tool.js";
export { WorkspaceDisclosureOwner } from "./workspace-disclosure.js";
import { registerPrivateReleaseModule } from "./private-release-tool.js";
import { filterLocalToolResult, localContentFailure, localProgressResult, safeLocalToolError, registerLocalContentResultModule } from "./local-content-security.js";
import { registerLocalSourceToolsModule } from "./local-source-tools.js";
import registerBuilderManager from "./builder-manager.js";
import { registerBuilderPhaseWorker } from "./builder-phase-worker.js";
import { openManagerBackgroundWorkerHost } from "../builder-manager-phase.js";
import { recordCapabilityObservation, type StartupRoute } from "../builder-manager-startup.js";

/** Installed host only. Snapshot after the selected factory's start handlers;
 * the observation never substitutes for a guard or changes tool selection. */
export function observeSelectedCapabilityStartup(pi: PiRuntime, route: StartupRoute, assertStable: () => void) {
  const factoryRegistered: string[] = [];
  let authenticated = false, recorded = false;
  return {
    pi: new Proxy(pi, { get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property === "registerTool" && target.registerTool) return (definition: PiToolDefinition) => {
        target.registerTool!(definition);
        factoryRegistered.push(definition.name);
      };
      return typeof value === "function" ? value.bind(target) : value;
    } }),
    authentication(value: boolean) { authenticated = value; },
    install() { pi.on?.("session_start", () => {
      if (recorded) return;
      recorded = true;
      try {
        assertStable();
        recordCapabilityObservation(route, {
          gate: route !== "builder-manager" ? "ordinary-composition" : authenticated ? "manager-authenticated" : "manager-binding-unverified",
          factoryRegistered, sessionRegistered: pi.getAllTools?.().map(tool => tool.name) ?? null,
          active: pi.getActiveTools?.() ?? null,
        });
      } catch { /* No observation when the host cannot prove its lifetime. */ }
    }); },
  };
}

/** Fixed selected-host factories; neither is part of ordinary extension discovery. */
export function registerSelectedBuilderManager(pi: PiRuntime, lifecycle: PiSessionLifecycle,
  observeAuthentication: (authenticated: boolean) => void, modules: readonly PiExtensionModule[], nativeReadTool: PiToolDefinition,
  bashRenderers: Pick<PiToolDefinition, "renderCall" | "renderResult">): void {
  registerBuilderManager(captureModuleShutdownHandlers(pi, lifecycle), undefined, observeAuthentication, true);
  const fixedTicketContext: PiExtensionModule = (runtime, owner) => registerContextUiModuleWithOptions(runtime, { lifecycle: owner, fixedTicket: true });
  registerPiSessionModules(pi, lifecycle, modules.map(module => module === registerContextUiModule ? fixedTicketContext : module), nativeReadTool, bashRenderers);
}
export function registerSelectedBuilderPhaseWorker(pi: PiRuntime, lifecycle: PiSessionLifecycle): void {
  registerBuilderPhaseWorker(pi);
  pi.on?.("session_shutdown", (event, context) => lifecycle.shutdown(event, context));
}
export function registerSelectedBackgroundBuilderPhaseWorker(pi: PiRuntime, lifecycle: PiSessionLifecycle): void {
  registerBuilderPhaseWorker(pi, openManagerBackgroundWorkerHost);
  pi.on?.("session_shutdown", (event, context) => lifecycle.shutdown(event, context));
}
import { recordSourceGuardCoverage } from "./source-guard-coverage.js";
import type { PiWorkflowContext } from "../workflow-native.js";
import { registerRepoSetupModule } from "./repo-setup.js";
export { boundJson, MAX_TOOL_BYTES, MAX_TOOL_LINES } from "./tool-result.js";
import { registerQuestionModule } from "./question.js";import { registerTodoModule } from "./todo.js";
import { registerContextUiModule, registerContextUiModuleWithOptions } from "./context-ui.js";
import { registerGitContextUiModule } from "./git-context-ui.js";
import { registerAgentContextUiModule } from "./agent-context-ui.js";
import { registerHerdrLifecycleModule } from "./herdr-lifecycle.js";
import { registerDirtyBorrowApprovalModule } from "./dirty-borrow-approval.js";
import { registerChildReconciliationModule } from "../child-reconciliation.js";
import { registerTerminalReconciliationModule } from "../terminal-reconciliation.js";
import { registerExecutionCustodyModule, registerPhaseReportModule, registerPreparedWorkflowModule, registerWorkflowPolicyModule } from "./prepared-workflow.js";
import {
  registerBundledEditorsModule,
  createBundledEditorsModule,
  type BundledEditorFactory,
} from "./bundled-editors.js";

// PAP-145 modules adapt the MIT-licensed Pi 0.80.8 examples at
// examples/extensions/{question,todo,status-line,overlay-qa-tests}.ts.
export const PI_EXAMPLE_VERSION = "0.80.8";
export const PI_EXAMPLE_SOURCES = [
  "examples/extensions/question.ts",
  "examples/extensions/todo.ts",
  "examples/extensions/status-line.ts",
  "examples/extensions/overlay-qa-tests.ts",
] as const;

export interface PiToolCall { name?: string; toolName?: string; input: Record<string, unknown> }
export type PiTicketAction = "read" | "show" | "list" | "comment" | "inspect" | "create" | "update" | "set-status";
export interface PiTicketToolInput extends Record<string, unknown> {
  action: PiTicketAction;
  id?: string;
  content?: string;
  search?: string;
}
export interface PiTextContent { type: "text"; text: string }
export interface PiToolResult<TDetails extends Record<string, unknown> = Record<string, unknown>> { content: PiTextContent[]; details: TDetails; isError?: boolean; structuredContent?: unknown }
export interface PiToolTheme {
  fg: (color: string, text: string) => string;
  bold: (text: string) => string;
}
export interface PiToolComponent { render: (width: number) => string[]; invalidate: () => void }
export interface PiToolDefinition<TInput extends Record<string, unknown> = Record<string, unknown>, TDetails extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: TSchema;
  executionMode?: "parallel" | "sequential";
  execute: (toolCallId: string, input: TInput, signal: AbortSignal | undefined, onUpdate: ((result: PiToolResult<TDetails>) => void) | undefined, context: unknown) => Promise<PiToolResult<TDetails>>;
  renderCall?: (args: TInput, theme: PiToolTheme, context: unknown) => PiToolComponent;
  renderResult?: (result: PiToolResult<TDetails>, options: { expanded: boolean; isPartial?: boolean }, theme: PiToolTheme, context: unknown) => PiToolComponent;
}
export interface PiSafetyDecision { allowed: boolean; reason?: string }
export interface PiAgentMessage { role?: string; stopReason?: string; errorMessage?: string; content?: unknown }
export interface PiRuntime {
  setActiveTools?: (names: string[]) => void;
  getAllTools?: () => readonly { name: string; description?: string }[];
  getActiveTools?: () => string[];
  getThinkingLevel?: () => string;
  registerTool?: <TInput extends Record<string, unknown>, TDetails extends Record<string, unknown>>(tool: PiToolDefinition<TInput, TDetails>) => void;
  on?: {
    (event: "tool_call", handler: (call: PiToolCall) => unknown): void;
    (event: "agent_end", handler: (event: { messages: PiAgentMessage[] }) => unknown): void;
    (event: string, handler: (event: unknown, context: unknown) => unknown): void;
  };
  registerCommand?: (name: string, options: { description: string; handler: (args: string, context: unknown) => unknown }) => void;
  registerShortcut?: (shortcut: string, options: { description: string; handler: (context: unknown) => unknown }) => void;
}
export type PiSessionShutdownHandler = (event: unknown, context: unknown) => unknown;
export interface PiSessionLifecycle {
  addShutdownStep(step: PiSessionShutdownHandler): void;
  trackRegistryAccess<T>(access: () => T | Promise<T>): Promise<T>;
  shutdown(event?: unknown, context?: unknown): Promise<void>;
}
export type PiExtensionModule = (pi: PiRuntime, lifecycle?: PiSessionLifecycle) => void;

export function createPiSessionLifecycle(closeRegistry: () => void = closeDb): PiSessionLifecycle {
  const shutdownSteps: PiSessionShutdownHandler[] = [];
  const registryAccess = new Set<Promise<unknown>>();
  let closing = false;
  let shutdownPromise: Promise<void> | undefined;

  return {
    addShutdownStep(step) {
      if (closing) throw new Error("Pi session shutdown has already started.");
      shutdownSteps.push(step);
    },
    trackRegistryAccess<T>(access: () => T | Promise<T>): Promise<T> {
      if (closing) return Promise.reject(new Error("Pi session is shutting down."));
      let tracked: Promise<T>;
      try {
        tracked = Promise.resolve(access());
      } catch (error) {
        tracked = Promise.reject(error);
      }
      registryAccess.add(tracked);
      void tracked.then(
        () => registryAccess.delete(tracked),
        () => registryAccess.delete(tracked),
      );
      return tracked;
    },
    shutdown(event?: unknown, context?: unknown): Promise<void> {
      if (shutdownPromise) return shutdownPromise;
      closing = true;
      // Memoize BEFORE synchronous shutdown/abort callbacks can re-enter.
      // Keep immediate revocation; deferring the whole cleanup would reopen a
      // publication window between shutdown() and its first microtask.
      let resolveShutdown!: () => void, rejectShutdown!: (error: unknown) => void;
      shutdownPromise = new Promise<void>((resolve, reject) => { resolveShutdown = resolve; rejectShutdown = reject; });
      void (async () => {
        const disposal = shutdownSteps.map((step) => {
          try { return Promise.resolve(step(event, context)); }
          catch (error) { return Promise.reject(error); }
        });
        await Promise.allSettled(disposal);
        await Promise.allSettled([...registryAccess]);
        closeRegistry();
      })().then(resolveShutdown, rejectShutdown);
      return shutdownPromise;
    },
  };
}

export function registerPiSessionModules(
  pi: PiRuntime,
  lifecycle: PiSessionLifecycle,
  modules: readonly PiExtensionModule[] = PI_PA_MODULES,
  nativeReadTool?: PiToolDefinition,
  nativeBashRenderers?: Pick<PiToolDefinition, "renderCall" | "renderResult">,
): void {
  // Trusted native composition only; these inputs confer neither source provenance
  // nor capability and are not accepted from model JSON or environment.
  if (nativeReadTool && nativeReadTool.name !== "read") throw new Error("Native reader definition must replace read.");
  const { renderCall, renderResult } = nativeBashRenderers ?? {};
  // The hooks share per-card state. Do not mix renderers or take any other
  // fields (in particular execute) from the host's Bash definition.
  const bashRenderers = typeof renderCall === "function" && typeof renderResult === "function"
    ? { renderCall, renderResult } : undefined;
  const deploymentId = documentToolDeployment(), policyDeploymentId = policyDocumentDeployment();
  const managerObservation = isManagerObservationLaunch(process.env.PA_DEPLOYMENT_ID);
  if (managerObservation) pi.on?.("tool_call", (raw: unknown) => {
    const call = raw as PiToolCall;
    if (!MANAGER_OBSERVATION_TOOLS.includes(call.toolName ?? call.name ?? "")) return { block: true, reason: new ModeCapabilityError("CAPABILITY_OMITTED").message };
  });
  // Native per-registration lifetime, never an identity/grant supplied by a
  // tool argument, env or another session. Install revocation before module
  // cleanup; shutdown still awaits in-flight accesses before registry close.
  const readLifetime = new AbortController();
  lifecycle.addShutdownStep(() => { readLifetime.abort(); });
  // Capability admission precedes execution. Source-aware output protection also
  // covers direct/delegated custom calls outside document profiles. No role list.
  const registeredTools = new Set<string>();
  const guardedRuntime = new Proxy(pi, {
    get(target, property) {
      // Pi ignores unknown tool names in setActiveTools. Preserve deliberate
      // module omission in small/custom compositions as well as the real host.
      if (property === "getAllTools") return () => [...(target.getAllTools?.() ?? []),
        ...[...registeredTools].map(name => ({ name }))];
      if (property === "registerTool") return (definition: PiToolDefinition) => {
        if (managerObservation && !MANAGER_OBSERVATION_TOOLS.includes(definition.name)) return;
        const base = definition.name === "read" && nativeReadTool ? nativeReadTool : definition;
        let tool = base, originalReadCaller: PiDocumentCaller | undefined;
        const registered: PiToolDefinition = { ...tool, ...(tool.name === "bash" ? bashRenderers : undefined), execute: (...args) => {
        const access = lifecycle.trackRegistryAccess(async () => {
        // Reject late calls before native authentication can reopen the registry.
        // Policy custom tools retain the existing common guard. Retained custom
        // services keep their own finite failure contracts; only the newly
        // registered built-in replacements need this added direct-call gate.
        if (deploymentId && (policyDeploymentId || ["read", "bash"].includes(tool.name))) assertNativeDocumentTool(deploymentId, { toolName: tool.name, input: args[1] }, args[4] as PiWorkflowContext, originalReadCaller);
        // Reserve the exact URI even in unselected/retained hosts: never let a
        // missing immutable route reinterpret it as an ordinary local filename.
        if (tool.name === "read" && isSelectedResourceRead(args[1]) && !originalReadCaller) throw new ModeCapabilityError("CAPABILITY_BINDING");
        const safety = interceptToolCall({ toolName: tool.name, input: args[1] });
        if (!safety.allowed) throw safeLocalToolError(tool.name, new Error(safety.reason ?? "Shared safety did not admit this tool call."));
        const update = args[3];
        // Partial custom output may split a secret across updates. Never forward
        // unchecked fragments to the TUI or its runtime capture.
        const checkedArgs = [...args] as Parameters<PiToolDefinition["execute"]>;
        if (tool.name === "read") checkedArgs[2] = args[2]
          ? AbortSignal.any([readLifetime.signal, args[2]]) : readLifetime.signal;
        if (update) checkedArgs[3] = () => {
          if (tool.name !== "read" || !checkedArgs[2]?.aborted) update(localProgressResult());
        };
        try {
          const result = filterLocalToolResult(tool.name, await tool.execute(...checkedArgs));
          // Defense in depth for a delegated reader that ignores its signal.
          // Checked bytes are still withheld after revocation/cancellation.
          if (tool.name === "read" && checkedArgs[2]?.aborted)
            return localContentFailure(new SourceContentSecurityError("LOCAL_SOURCE_UNAVAILABLE", "cancelled"));
          return result;
        } catch (error) {
          if (tool.name === "read" && checkedArgs[2]?.aborted)
            return localContentFailure(new SourceContentSecurityError("LOCAL_SOURCE_UNAVAILABLE", "cancelled"));
          throw safeLocalToolError(tool.name, error);
        }
        });
        if (tool.name === "read") {
          // This is the promise returned to the actual registered API caller.
          // No async wrapper or chained return may sit after its final fence:
          // checking only the inner registry callback leaves settlement hops in
          // which shutdown can revoke an as-yet-unpublished result.
          return new Promise<PiToolResult>((resolve, reject) => {
            void access.then(result => {
              const checked = filterLocalToolResult("read", result);
              if (readLifetime.signal.aborted || args[2]?.aborted) {
                resolve(localContentFailure(new SourceContentSecurityError("LOCAL_SOURCE_UNAVAILABLE", "cancelled")));
                return;
              }
              try {
                if (originalReadCaller && isSelectedResourceRead(args[1])) assertSelectedResourceRead(originalReadCaller, args[1], args[4]);
                resolve(checked);
              } catch (error) { reject(safeLocalToolError("read", error)); }
            }, reject);
          });
        }
        return access.catch(error => {
          // Preserve retained intake's bounded late-call result without
          // reopening its registry after shutdown. Policy callers keep rejection.
          if (!policyDeploymentId && tool.name === "pa_ticket_intake") return ticketIntakeFailure(error);
          if (tool.name === EVIDENCE_WORKSPACE_TOOL) return unavailableWorkspaceResult();
          throw error;
        });
        } };
        target.registerTool?.(registered);
        if (target.registerTool) registeredTools.add(registered.name);
        if (tool.name === "read" && policyDeploymentId) pi.on?.("session_start", (_event, context) => {
          // The final native/guarded definition is known now; identity is only
          // available at session_start. Replace read in place, never add a grant.
          if (originalReadCaller || readLifetime.signal.aborted) return;
          const caller = authenticatePiReadonlyDocumentCaller(context as PiWorkflowContext);
          if (caller.deploymentId !== policyDeploymentId) throw new ModeCapabilityError("CAPABILITY_BINDING");
          if (!hasModeResources(caller.capabilities) || !capabilityToolSelected(caller.capabilities.policy, "read")) return;
          originalReadCaller = caller;
          tool = createSelectedResourceReadTool(caller, base);
          target.registerTool?.({ ...tool, execute: registered.execute });
        });
      };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const moduleRuntime = captureModuleShutdownHandlers(guardedRuntime, lifecycle);
  for (const registerModule of modules) registerModule(moduleRuntime, lifecycle);
  if (managerObservation) {
    // Even built-in write/bash definitions not registered through this proxy
    // stay omitted. The tool-call guard also blocks stale direct selections.
    const exposeManager = () => pi.setActiveTools?.([...MANAGER_OBSERVATION_TOOLS]);
    pi.on?.("session_start", exposeManager);
    pi.on?.("before_agent_start", exposeManager);
  }
  pi.on?.("session_shutdown", (event, context) => lifecycle.shutdown(event, context));
}

function captureModuleShutdownHandlers(pi: PiRuntime, lifecycle: PiSessionLifecycle): PiRuntime {
  if (!pi.on) return pi;
  const forward = pi.on.bind(pi) as (event: string, handler: PiSessionShutdownHandler) => void;
  const on = ((event: string, handler: PiSessionShutdownHandler): void => {
    if (event === "session_shutdown") lifecycle.addShutdownStep(handler);
    else forward(event, handler);
  }) as NonNullable<PiRuntime["on"]>;
  return new Proxy(pi, {
    get(target, property) {
      if (property === "on") return on;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** True only inside a bare Builder Manager session: the launcher sets the write guard for that route alone. */
export function isBuilderManagerSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PA_TEAM === "builder" && env.PA_MODE === "manager" && Boolean(env[REPOSITORY_WRITE_GUARD_ENV]);
}

/** Builder Manager tools (PAP-406): the same pa-core operations as `ppa delegate` and `ppa builder-writer`. */
export function createBuilderManagerTools(): PiToolDefinition[] {
  return [
    {
      name: "pa_delegate", label: "PA Delegate",
      description: "Print the command that starts the child Implement session for this Manager's ticket. Starts nothing; the operator runs the command.",
      parameters: Type.Object({ runtime: Type.Optional(Type.String()), headless: Type.Optional(Type.Boolean()) }),
      execute: async (_toolCallId, input, _signal, _onUpdate, _context) => toolResult(() => delegateImplement({
        runtime: typeof input.runtime === "string" ? input.runtime : undefined, headless: input.headless === true,
        headlessSupported: piBuilderCapabilities.headlessSupported })),
    },
    {
      name: "pa_builder_writer", label: "PA Builder Writer",
      description: "Take (claim), give back (release) or inspect (status) the single-writer lease of the ticket checkout. After claim, write only inside the returned checkout.",
      parameters: Type.Object({ action: Type.String() }),
      execute: async (_toolCallId, input, _signal, _onUpdate, _context) => toolResult(() => {
        const action = stringInput(input, "action");
        if (!BUILDER_WRITER_ACTIONS.includes(action as BuilderWriterAction)) throw new Error(`Unknown action: ${action}. Use claim, release or status.`);
        return runBuilderWriter(action as BuilderWriterAction, { managerWriteSupported: piBuilderCapabilities.managerWriteSupported });
      }),
    },
  ];
}

export function createPaTools(lifecycle?: PiSessionLifecycle): PiToolDefinition[] {
  const ticket = createPaTicketTool();
  return [
    ticket,
    ...(isBuilderManagerSession() ? createBuilderManagerTools() : []),
    {
      name: "pa_bulletin", label: "PA Bulletin", description: "List active PA bulletins.",
      parameters: Type.Object({ action: Type.String() }),
      execute: async (_toolCallId, input, _signal, _onUpdate, _context) => toolResult(() => { if (input.action !== "list") throw new Error("Only bulletin list is available."); return new BulletinStore().readActive(); })
    },
    {
      name: "pa_registry", label: "PA Registry", description: "Read bounded PA deployment registry data.",
      parameters: Type.Object({ action: Type.String(), id: Type.Optional(Type.String()) }),
      execute: async (_toolCallId, input, _signal, _onUpdate, _context) => trackedRegistryResult(lifecycle, () => registryTool(input))
    },
    {
      name: "pa_status", label: "PA Status", description: "Read the status of one PA deployment.",
      parameters: Type.Object({ id: Type.String() }),
      execute: async (_toolCallId, input, _signal, _onUpdate, _context) => trackedRegistryResult(lifecycle, () => { const id = stringInput(input, "id"); return queryDeploymentStatus(id) ?? { error: `Deployment not found: ${id}` }; })
    },
  ];
}

export function createPaExtension(): { name: string; tools: PiToolDefinition[]; tool_call: (call: PiToolCall) => PiSafetyDecision } {
  return { name: "pi-pa", tools: createPaTools(), tool_call: interceptToolCall };
}

export const registerPaToolsModule: PiExtensionModule = (pi, lifecycle) => {
  for (const tool of createPaTools(lifecycle)) pi.registerTool?.(tool);
  registerDirtyBorrowApprovalModule(pi, lifecycle);
  registerChildReconciliationModule(pi, lifecycle);
  registerTerminalReconciliationModule(pi, lifecycle);
  registerPreparedWorkflowModule(pi, lifecycle);
  registerWorkflowPolicyModule(pi, lifecycle);
  registerPhaseReportModule(pi, lifecycle);
  pi.on?.("tool_call", (call) => {
    const decision = interceptToolCall(call);
    return decision.allowed ? undefined : { block: true, reason: decision.reason };
  });
  registerExecutionCustodyModule(pi, lifecycle);
  registerAdvisoryModule(pi, lifecycle);
  registerOperationModule(pi, lifecycle);
  pi.on?.("agent_end", (event) => {
    const deployDir = process.env.PA_DEPLOYMENT_DIR;
    if (deployDir) {
      persistTerminalStatus(event.messages, deployDir, process.env);
      recordSourceGuardCoverage(event.messages, process.env);
    }
  });
};

export const PI_PA_NON_EDITOR_MODULES: readonly PiExtensionModule[] = [
  registerLocalSourceToolsModule,
  registerLocalContentResultModule,
  registerPaToolsModule,
  registerTemplateModule,
  registerJsonWorkflowModule,
  registerOrdinaryReportModule,
  registerPrivateReleaseModule,
  registerCapabilitySessionModule,
  registerRepoSetupModule,
  registerQuestionModule,
  registerTodoModule,
  registerContextUiModule,
  registerGitContextUiModule,
  registerAgentContextUiModule,
  registerHerdrLifecycleModule,
];

export function createPiPaModules(editorFactories: readonly BundledEditorFactory[]): readonly PiExtensionModule[] {
  return [createBundledEditorsModule(editorFactories), ...PI_PA_NON_EDITOR_MODULES];
}

export const PI_PA_MODULES: readonly PiExtensionModule[] = [
  registerBundledEditorsModule,
  ...PI_PA_NON_EDITOR_MODULES,
];

export default function registerPiPaExtension(pi: PiRuntime): void {
  configurePiRegistryBinding();
  registerPiSessionModules(pi, createPiSessionLifecycle());
}

export function persistTerminalStatus(messages: PiAgentMessage[], deployDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const message = [...messages].reverse().find((candidate) => candidate.role === "assistant" && typeof candidate.stopReason === "string");
  if (!message?.stopReason) return;
  const diagnostic = message.stopReason === "error"
    ? (message.errorMessage || assistantText(message.content) || "Pi agent terminated with an error").slice(-2000)
    : undefined;
  const status = {
    type: "agent_end" as const,
    stopReason: message.stopReason,
    ...(diagnostic ? { error: diagnostic } : {}),
    timestamp: new Date().toISOString(),
  };
  writePiTerminalStatus(deployDir, status);
  auditPiValueFromEnvironment(env, "terminal-status", status);
  if (diagnostic) auditPiValueFromEnvironment(env, "extension-diagnostic", diagnostic);
}

function registryTool(input: Record<string, unknown>): unknown {
  const action = stringInput(input, "action");
  if (action === "show") { const id = stringInput(input, "id"); return { status: queryDeploymentStatus(id), events: getDeploymentEvents(id) }; }
  if (action === "list") return queryDeploymentStatuses();
  throw new Error("Unsupported registry action.");
}

function toolResult(read: () => unknown): PiToolResult {
  return { content: [{ type: "text", text: boundJson(read()) }], details: {} };
}

function trackedRegistryResult(lifecycle: PiSessionLifecycle | undefined, read: () => unknown): Promise<PiToolResult> {
  return lifecycle ? lifecycle.trackRegistryAccess(() => toolResult(read)) : Promise.resolve(toolResult(read));
}

function stringInput(input: Record<string, unknown>, key: string): string { const value = input[key]; if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required.`); return value; }
function assistantText(value: unknown): string { if (typeof value === "string") return value; if (Array.isArray(value)) return value.map((item) => item && typeof item === "object" && "text" in item && typeof item.text === "string" ? item.text : "").filter(Boolean).join(" "); return ""; }
