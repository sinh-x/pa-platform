import { isCanonicalTicketId, loadDashboardRepositoryEntries, readDashboardProjects, readProjectDashboardObjectives,
  type DashboardObservation, type ProjectDashboardText } from "@pa-platform/pa-core";
import { captureDashboardSessionDetails } from "./session-capture.js";
import type { HerdrActivityObservation, SessionLocation, SessionMapping } from "./session-herdr.js";
import { defaultInventoryHost } from "./session-inventory.js";

interface DashboardSessionRow {
  deploymentId: string;
  project: string | null;
  ticket: string | null;
  team: string | null;
  mode: string | null;
  registryStatus: string | null;
  liveness: "verified-open";
  elapsedMinutes: number | null;
  activity: HerdrActivityObservation | null;
  placement: SessionMapping["state"];
  location: Pick<SessionLocation, "session" | "workspaceId" | "workspaceLabel" | "tabId" | "tabLabel"> | null;
  objective?: ProjectDashboardText;
}
interface DashboardSessions {
  rows: DashboardSessionRow[];
  /** Only qualifying process and repository coverage affects counts; an
   * unavailable activity or topology observation is a separate limitation. */
  countsComplete: boolean;
  topologyComplete: boolean;
  objectives: { state: "not-applicable" | "unavailable" } | { state: "observed"; observedAt: string };
}

export const DASHBOARD_RESPONSE_BYTES = 32 * 1024 * 1024;
type SessionsObservation = DashboardObservation<DashboardSessions, string>;

/** A separate owner read; errors here cannot replace a good ticket observation.
 * No CLI, HTTP, polling, control or persistence changes at this boundary. */
export async function readProjectDashboardSessions(
  host = { ...defaultInventoryHost(), repositories: loadDashboardRepositoryEntries },
  herdr?: Parameters<typeof captureDashboardSessionDetails>[1],
  timing?: Parameters<typeof captureDashboardSessionDetails>[2],
  { objectives = readProjectDashboardObjectives, current = () => true, responseBytes = DASHBOARD_RESPONSE_BYTES }:
  { objectives?: typeof readProjectDashboardObjectives; current?: () => boolean; responseBytes?: number } = {},
): Promise<SessionsObservation> {
  const startedAt = new Date().toISOString();
  try {
    let allowedProjects = new Set<string>();
    const { snapshot, processCoverage, topologyComplete, elapsed, activity } = await captureDashboardSessionDetails({ ...host,
      repositories() {
        const entries = host.repositories();
        const catalogue = readDashboardProjects(() => entries);
        if (catalogue.state === "unavailable") throw new Error("Project keys unavailable");
        allowedProjects = new Set(catalogue.data.map(project => project.key));
        // Match against all registry paths before exposing only allowed keys;
        // withholding a key must not make a previously ambiguous path unique.
        return entries;
      },
    }, herdr, timing);
    const rows: DashboardSessionRow[] = snapshot.rows.map(row => {
      const location = "location" in row.herdr ? row.herdr.location : null;
      return {
        deploymentId: row.deploymentId,
        project: row.repository && allowedProjects.has(row.repository) ? row.repository : null,
        ticket: isCanonicalTicketId(row.ticket) ? row.ticket : null,
        team: row.team, mode: row.mode, registryStatus: row.registryStatus,
        liveness: "verified-open", elapsedMinutes: elapsed.get(row.deploymentId) ?? null,
        activity: activity.get(row.deploymentId) ?? null, placement: row.herdr.state,
        location: location && { session: location.session, workspaceId: location.workspaceId, workspaceLabel: location.workspaceLabel,
          tabId: location.tabId, tabLabel: location.tabLabel },
      };
    });
    const unscoped = rows.some(row => row.project === null);
    const reasons = [...new Set([...snapshot.coverage.reasons, ...processCoverage.reasons, ...(unscoped ? ["project-association-unverified"] : [])])].sort();
    const data: DashboardSessions = { rows, countsComplete: processCoverage.complete && !unscoped, topologyComplete, objectives: { state: "not-applicable" } };
    const base: Exclude<SessionsObservation, { state: "unavailable" }> = reasons.length === 0 ? { state: "complete", data, capture: snapshot.capture }
      : { state: "partial", data, capture: snapshot.capture, reasons };
    const ids = [...new Set(rows.filter(row => row.project !== null).map(row => row.deploymentId))];
    if (!ids.length) return base;
    const unavailable: typeof base = { ...base, data: { ...data, objectives: { state: "unavailable" } } };
    if (!current()) return unavailable;
    try {
      const byId = objectives(ids);
      if (!current() || ids.some(id => byId[id]?.state === "unavailable" && byId[id].reason === "metadata-unavailable")) return unavailable;
      const observation: typeof base = { ...base, data: { ...data, objectives: { state: "observed", observedAt: new Date().toISOString() },
        rows: rows.map(row => row.project === null ? row : { ...row, objective: byId[row.deploymentId] ?? { state: "unavailable", reason: "not-recorded" } }) } };
      return Buffer.byteLength(JSON.stringify(observation)) <= Math.min(responseBytes, DASHBOARD_RESPONSE_BYTES) ? observation : unavailable;
    } catch { return unavailable; }
  } catch {
    return { state: "unavailable", capture: { startedAt, endedAt: new Date().toISOString() }, reasons: ["session-capture-unavailable"] };
  }
}
