import type { RuntimeName } from "../types.js";

export const SESSION_CAPABILITIES = [
  "config_retention", "audit_notice", "interactive", "task_tracking", "status_context", "ticket_worktree", "native_pa_tools", "resume", "background",
] as const;
export type SessionCapability = typeof SESSION_CAPABILITIES[number];
export type SessionCapabilityTier = "native" | "emulated" | "degraded" | "unsupported";

type Profile = { binary: string; capabilities: Readonly<Record<SessionCapability, SessionCapabilityTier>> };

/** Trusted platform-owned runtime facts, never populated from team YAML or argv. */
export const RUNTIME_SESSION_PROFILES: Readonly<Record<"pi" | "claudecode", Profile>> = Object.freeze({
  pi: Object.freeze({ binary: "ppa", capabilities: Object.freeze({
    config_retention: "native", audit_notice: "native", interactive: "native", task_tracking: "native",
    status_context: "native", ticket_worktree: "native", native_pa_tools: "native", resume: "native", background: "native",
  } as const) }),
  claudecode: Object.freeze({ binary: "cpa", capabilities: Object.freeze({
    config_retention: "emulated", audit_notice: "native", interactive: "native", task_tracking: "emulated",
    status_context: "emulated", ticket_worktree: "emulated", native_pa_tools: "degraded", resume: "unsupported", background: "unsupported",
  } as const) }),
});

export function runtimeProvides(runtime: RuntimeName | undefined, capability: SessionCapability): boolean {
  const tier = runtime === "pi" || runtime === "claudecode" ? RUNTIME_SESSION_PROFILES[runtime].capabilities[capability] : undefined;
  return tier === "native" || tier === "emulated";
}

export function supportsTicketWorktree(runtime: RuntimeName | undefined, binary?: string): boolean {
  return (runtime === "pi" || runtime === "claudecode") && runtimeProvides(runtime, "ticket_worktree")
    && (binary === undefined || RUNTIME_SESSION_PROFILES[runtime].binary === binary);
}
