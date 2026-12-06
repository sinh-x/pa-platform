import { isCanonicalTicketId, loadDashboardRepositoryEntries, readDashboardProjects, type DashboardObservation } from "@pa-platform/pa-core";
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
}
interface DashboardSessions {
  rows: DashboardSessionRow[];
  /** Only qualifying process and repository coverage affects counts; an
   * unavailable activity or topology observation is a separate limitation. */
  countsComplete: boolean;
  topologyComplete: boolean;
}

/** A separate owner read; errors here cannot replace a good ticket observation.
 * No CLI, HTTP, polling, control or persistence changes at this boundary. */
export async function readProjectDashboardSessions(
  host = { ...defaultInventoryHost(), repositories: loadDashboardRepositoryEntries },
  herdr?: Parameters<typeof captureDashboardSessionDetails>[1],
  timing?: Parameters<typeof captureDashboardSessionDetails>[2],
): Promise<DashboardObservation<DashboardSessions, string>> {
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
    const data = { rows, countsComplete: processCoverage.complete && !unscoped, topologyComplete };
    return reasons.length === 0 ? { state: "complete", data, capture: snapshot.capture }
      : { state: "partial", data, capture: snapshot.capture, reasons };
  } catch {
    return { state: "unavailable", capture: { startedAt, endedAt: new Date().toISOString() }, reasons: ["session-capture-unavailable"] };
  }
}
