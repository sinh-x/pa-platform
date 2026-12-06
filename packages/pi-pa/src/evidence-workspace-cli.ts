import { isCanonicalTicketId } from "@pa-platform/pa-core";
import { checkEvidenceWorkspace, type WorkspaceFailure } from "./evidence-workspace.js";

export const EVIDENCE_WORKSPACE_USAGE = "ppa evidence-workspace check [--ticket ID]  Verify the current checkout's assignment without printing a path.";
const guidance: Record<WorkspaceFailure | "input" | "unassigned", { source: string; reason: string; action: string; prerequisite: string; resume: string }> = {
  input: { source: "PPA command syntax", reason: "The check takes no repository or path override. Only an exact ticket ID is accepted for a linked checkout.",
    action: "Review the check syntax with ppa evidence-workspace --help.", prerequisite: "PPA with the check installed", resume: "Run the supported check from the exact checkout root." },
  unassigned: { source: "Tracked workspace assignments", reason: "The repository has no named workspace assignment; lookup is off.",
    action: "Ask the PAPC owner whether this repository should opt in.", prerequisite: "the intended repository is known", resume: "Check again only after the owner adds a tracked assignment on a compatible config revision." },
  configuration: { source: "Tracked and operator-local workspace configuration", reason: "The selected configuration was unavailable, changed, or did not match the workspace contract.",
    action: "Ask the configuration owners to inspect the selected tracked revision and the operator-local settings.", prerequisite: "the selected configuration and its owners are known", resume: "Check again after the owners confirm matching tracked bytes and valid settings." },
  "root-missing": { source: "Operator-local workspace configuration", reason: "An assigned repository requires an explicit private workspace root; none was configured.",
    action: "Ask the operator to review the local workspace root setting.", prerequisite: "the existing private storage and config owner are known", resume: "Check again after the operator configures the root separately." },
  "registry-mismatch": { source: "Canonical repository registry", reason: "A tracked workspace assignment does not match a unique effective repository registration.",
    action: "Ask the registry and configuration owners to compare the tracked assignment with the effective repository entry.", prerequisite: "both owners can inspect their own settings", resume: "Check again after the canonical registration and tracked assignment agree." },
  checkout: { source: "Physical Git checkout and repository registration", reason: "The current directory could not be verified as an exact registered checkout root.",
    action: "Confirm the intended checkout and its physical Git registration.", prerequisite: "access to the registered checkout", resume: "Run the check from the exact physical checkout root after registration is verified." },
  "ticket-worktree": { source: "Ticket branch and Treehouse lease", reason: "The checkout and ticket could not be matched to the same live lease and materialized branch at its recorded head.",
    action: "Ask the ticket and worktree owners to inspect the existing link and lease.", prerequisite: "the intended ticket and checkout are known", resume: "Check the same linked checkout with the exact ticket ID only after the owners verify the match." },
  destination: { source: "Workspace directory and filesystem checks", reason: "The existing directories, containment, owner access or physical filesystem identity could not be verified.",
    action: "Ask the storage owner to inspect the configured private directories and their mount and permission state.", prerequisite: "the owner can inspect the original storage", resume: "Check again only after supported private storage has been verified." },
  overlap: { source: "Physical workspace separation", reason: "A destination overlaps another named workspace or a checkout, Git directory or protected PA location.",
    action: "Ask the workspace and storage owners to compare the original assignments and layout.", prerequisite: "the owners can inspect the original configuration and storage", resume: "Check again after the owners establish disjoint destinations." },
  legacy: { source: "Legacy workspace marker presence", reason: "A legacy marker is still present in the canonical or requesting checkout; it was not read or changed.",
    action: "Ask the project owner to reconcile the legacy marker explicitly with the tracked assignment.", prerequisite: "the owner can review the existing project setup", resume: "Check again only after owner reconciliation; the check will never use the marker as a fallback." },
  "legacy-unknown": { source: "Legacy workspace marker presence", reason: "Absence of the legacy marker could not be established in the canonical or requesting checkout.",
    action: "Ask the project owner to inspect the existing marker location and its accessibility.", prerequisite: "the owner can inspect both checkouts as applicable", resume: "Check again after the owner establishes marker absence and accessibility." },
  changed: { source: "Final verification of checkout and workspace state", reason: "The observations changed during the check; no verified result was returned.",
    action: "Ask the relevant owner to identify the change while preserving the original configuration and checkout evidence.", prerequisite: "the owners can inspect the original state", resume: "Check again after the original checkout, lease and directories have stable matching evidence." },
};

export function renderEvidenceWorkspaceFailure(code: keyof typeof guidance): string {
  const { source, reason, action, prerequisite, resume } = guidance[code];
  return `Evidence workspace not verified.\nCondition: ${code === "input" ? "The read-only check did not start." : "The read-only check did not establish a verified assignment."}\nSource: ${source}.\nReason: ${reason}\nCorrection: ${action} Impact: ${action.startsWith("Ask") ? "none" : "read-only"}. Actor: operator. New approval: not required for this step. Prerequisite: ${prerequisite}.\nResume Action: ${resume}`;
}

export function runEvidenceWorkspaceCommand(args: string[], io: { stdout(text: string): void; stderr(text: string): void }): number {
  if ((args.length === 1 && args[0] === "--help") || (args.length === 2 && args[0] === "check" && args[1] === "--help")) {
    io.stdout(EVIDENCE_WORKSPACE_USAGE);
    return 0;
  }
  if (args[0] !== "check" || !(args.length === 1 || args.length === 3 && args[1] === "--ticket" && isCanonicalTicketId(args[2]))) {
    io.stderr(renderEvidenceWorkspaceFailure("input"));
    return 2;
  }
  const ticket = args[2];
  const result = checkEvidenceWorkspace({ cwd: process.cwd(), ...(ticket ? { ticket } : {}) });
  if (result.status === "verified") {
    io.stdout("Evidence workspace assignment verified for this checkout. No path was disclosed and no file access was granted.");
    return 0;
  }
  io.stderr(renderEvidenceWorkspaceFailure(result.status === "refused" ? result.reason : "unassigned"));
  return 1;
}
