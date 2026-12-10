import type { DeployMode, RuntimeName, TeamConfig } from "../types.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import { isRogueOneTeam } from "./rogue-one.js";
import { RUNTIME_SESSION_PROFILES, SESSION_CAPABILITIES, runtimeProvides, type SessionCapability } from "./runtime-profile.js";

export type SessionKind = "managed" | "general";
const GENERAL_BASE = ["interactive", "config_retention", "audit_notice"] as const;

/** Only this compatibility seam knows the pre-declaration selector. */
export function usesLegacyGeneralSession(team: string, mode?: DeployMode): boolean {
  return mode?.session_kind === undefined && isRogueOneTeam(team);
}

export function sessionKind(team: Pick<TeamConfig, "name">, mode?: DeployMode): SessionKind {
  return mode?.session_kind ?? (usesLegacyGeneralSession(team.name, mode) ? "general" : "managed");
}

export function sessionKindWarning(team: TeamConfig, mode?: DeployMode): string | undefined {
  return usesLegacyGeneralSession(team.name, mode)
    ? "Using the legacy general-session default for rogue-one. Ask the config owner to declare session_kind: general on the selected mode."
    : undefined;
}

export function parseSessionRequirements(raw: Record<string, unknown>): Pick<DeployMode, "session_kind" | "requires"> {
  const kind = raw["session_kind"], requirements = raw["requires"];
  if (Object.hasOwn(raw, "session_kind") && kind !== "general" && kind !== "managed") throw new Error("Mode session_kind must be managed or general.");
  if (Object.hasOwn(raw, "requires") && (!Array.isArray(requirements) || requirements.length > SESSION_CAPABILITIES.length
    || !requirements.every(id => SESSION_CAPABILITIES.includes(id as SessionCapability)) || new Set(requirements).size !== requirements.length)) {
    throw new Error("Mode requires must list unique, recognized runtime capability IDs.");
  }
  return { ...(kind ? { session_kind: kind as SessionKind } : {}), ...(Array.isArray(requirements) ? { requires: [...requirements] as SessionCapability[] } : {}) };
}

export class SessionCapabilityError extends Error {
  constructor(missing: SessionCapability) {
    const providers = (Object.keys(RUNTIME_SESSION_PROFILES) as Array<keyof typeof RUNTIME_SESSION_PROFILES>).filter(runtime => runtimeProvides(runtime, missing));
    super("Deployment not started: the runtime does not provide a capability required by the selected mode.\n" + formatBoundedFiveFieldDiagnostic({
      condition: "No deployment was created",
      source: "Selected mode requirements and platform runtime profile",
      reason: `Missing capability: ${missing}. Runtimes that provide it: ${providers.join(", ") || "none"}`,
      correction: "Choose a listed runtime or ask the configuration owner to review the requirement. Impact: none to ask. Actor: operator. New approval: no separate approval to ask. Prerequisite: a runtime that meets all mode requirements",
      resumeAction: "Retry only with a compatible runtime and mode; admission is checked again",
    }, 1800));
    this.name = "SessionCapabilityError";
  }
}

export function assertSessionCapabilities(runtime: RuntimeName, team: TeamConfig, mode?: DeployMode): void {
  const required = new Set<SessionCapability>([...(sessionKind(team, mode) === "general" ? GENERAL_BASE : []), ...(mode?.requires ?? [])]);
  for (const capability of required) if (!runtimeProvides(runtime, capability)) throw new SessionCapabilityError(capability);
}
