import type { DeployMode, TeamConfig } from "../types.js";
import { formatBoundedFiveFieldDiagnostic } from "../repos.js";

export type SessionKind = "general" | "managed";
export type SessionKindSelection = Readonly<{
  kind: SessionKind;
  source: "declared" | "compatibility" | "default" | "registry";
}>;

/** Legacy single-mode selection only. An explicit declaration always wins. */
export function usesLegacyGeneralSelection(team: Pick<TeamConfig, "name" | "deploy_modes">): boolean {
  return team.name === "rogue-one" && !team.deploy_modes?.some(mode => mode.session_kind !== undefined);
}

/** A selected mode decides fresh launches; authenticated start evidence decides resume. */
export function resolveSessionKind(team: Pick<TeamConfig, "name" | "deploy_modes">, mode?: DeployMode, start?: { rogue_one?: boolean }): SessionKindSelection {
  if (start) return { kind: start.rogue_one === true ? "general" : "managed", source: "registry" };
  if (mode?.session_kind !== undefined) return { kind: mode.session_kind, source: "declared" };
  if (mode && usesLegacyGeneralSelection(team)) return { kind: "general", source: "compatibility" };
  return { kind: "managed", source: "default" };
}

export const LEGACY_GENERAL_NOTICE = "Using compatibility mode for this general session. Ask the PAPC configuration owner to set session_kind: general on the selected mode.";

/** Also used at the plan boundary, where a typed mode need not have come from YAML. */
export function generalModeConflict(mode: {
  mode_type?: unknown; require_ticket?: unknown; document_profile?: unknown; capability_policy?: unknown;
}): string | undefined {
  if (mode.mode_type !== "interactive") return "a general session requires mode_type: interactive";
  if (mode.require_ticket !== undefined && mode.require_ticket !== false) return "a general session cannot require a ticket (require_ticket)";
  if (mode.document_profile !== undefined) return "a general session cannot carry document_profile";
  if (mode.capability_policy !== undefined) return "a general session cannot carry capability_policy";
  return undefined;
}

export class SessionDeclarationError extends Error {
  constructor(reason: string) {
    const headline = "Deployment configuration is not valid.\n";
    super(headline + formatBoundedFiveFieldDiagnostic({
      condition: "the selected configuration could not be validated; no session was started",
      source: "PAPC deployment mode declaration",
      reason,
      correction: "ask the PAPC owner to correct the mode declaration. Impact: none. Actor: operator. New approval: not required to ask. Prerequisite: identify the selected configuration",
      resumeAction: "validate the corrected configuration before retrying; launch admission is checked again",
    }, 2000 - headline.length));
    this.name = "SessionDeclarationError";
  }
}
