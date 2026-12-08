import { JsonWorkflowError, queryReadonlyDeploymentEvents } from "@pa-platform/pa-core";
import { inspectBuilderFirstPhase, readBuilderPhasePackage, type BuilderFirstPhaseSelector, type BuilderPhasePackageSelector } from "./builder-phase-intake.js";
import { authenticatePiManagerObservation } from "./ticket-session.js";
import type { TreehouseClient } from "./treehouse.js";
import type { PiWorkflowContext } from "./workflow-native.js";

export const MANAGER_OBSERVATION_TOOLS = Object.freeze(["pa_workflow", "pa_bulletin", "pa_status", "read"]);
// Load-time omission only. No authority is inferred from this marker; every
// checkout/package observation reauthenticates its live native session.
export function isManagerObservationLaunch(id: string | undefined): boolean {
  if (!id || !/^d-[a-f0-9]{6}$/.test(id)) return false;
  try {
    return queryReadonlyDeploymentEvents(id, true).some(e => e.event === "started" && e.team === "builder" && e.mode === "manager"
      && /^analyst-handoff-manager\/v1:[a-z][a-z0-9.-]{0,127}:[a-f0-9]{64}$/.test(e.note ?? ""));
  } catch { return false; }
}

/** The selector names exact evidence, not a caller or a checkout request. */
export function observePiManagerHandoff(row: Record<string, unknown>, context: PiWorkflowContext, treehouse?: TreehouseClient) {
  const hasCheckout = ["worktreeRoot", "leaseId", "startSha"].some(key => Object.hasOwn(row, key));
  const keys = ["action", "repo", "ticket", "runId", "subjectSha256", "decisionId", ...(hasCheckout ? ["worktreeRoot", "leaseId", "startSha"] : [])];
  if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row, key) || typeof row[key] !== "string")
    || ![row.repo, row.runId, row.decisionId].every(id => /^[a-z][a-z0-9.-]{0,127}$/.test(id as string))
    || !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(row.ticket as string) || (row.ticket as string).length > 64
    || !/^[a-f0-9]{64}$/.test(row.subjectSha256 as string)
    || hasCheckout && (!/^[a-f0-9]{40}$/.test(row.startSha as string) || !(row.worktreeRoot as string).startsWith("/") || (row.worktreeRoot as string).length > 4096
      || !/^[A-Za-z0-9._-]{1,128}$/.test(row.leaseId as string))) throw new JsonWorkflowError("WORKFLOW_CONTRACT", "builder-phase-selection", "builder-phase-owner");
  const selector = row as unknown as BuilderPhasePackageSelector;
  const expected = { ...selector, note: `analyst-handoff-manager/v1:${selector.runId}:${selector.subjectSha256}` };
  const authenticate = () => {
    try { authenticatePiManagerObservation(context, expected); }
    catch { throw new JsonWorkflowError("WORKFLOW_AUTHORITY", "builder-manager-foreground", "launcher-owner"); }
  };
  authenticate();
  const result = hasCheckout ? inspectBuilderFirstPhase(row as unknown as BuilderFirstPhaseSelector, treehouse) : readBuilderPhasePackage(selector);
  authenticate();
  return { schemaVersion: "pa-workflow-result/v1", ok: true, action: "observe-handoff", result, executionAdmitted: false as const };
}
