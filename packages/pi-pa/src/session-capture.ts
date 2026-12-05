import { captureSessionProcesses, defaultInventoryHost, recheckSessionProcesses, sessionDisplayText, type InventoryHost, type SessionFilters, type SessionRow } from "./session-inventory.js";
import { captureHerdrLocations, type HerdrActivityObservation, type ReportedAgentLocation, type SessionLocation, type SessionMapping } from "./session-herdr.js";
import { defaultHerdrSource, type HerdrSource } from "./session-herdr-source.js";
import { readSessionElapsedClock, sessionElapsedMinutes, type SessionElapsedClock } from "./session-elapsed.js";
export interface SessionSnapshot {
  schemaVersion: "ppa-sessions/v1";
  capture: { startedAt: string; endedAt: string };
  scope: "local-linux-ppa-pi-existing-launch-evidence";
  filters: SessionFilters & { all: boolean };
  coverage: { complete: boolean; reasons: string[]; candidatesObserved: number; diagnosticsOmitted: number };
  rows: Array<SessionRow & { herdr: SessionMapping }>;
}
/** Shared factual projection for the CLI and future separately authorized readers.
 * Fresh per call, no persistence, registry reconciliation or launcher backfill. */
export async function captureSessions(filters: SessionFilters & { all?: boolean }, host: InventoryHost = defaultInventoryHost(), herdr: HerdrSource = defaultHerdrSource()): Promise<SessionSnapshot> {
  return (await capture(filters, host, herdr, false)).snapshot;
}

// Advisory agent-list observations are internal to the human CLI view. They
// are not ppa-sessions/v1 rows or the dashboard's stricter activity matches.
export interface SessionViewCapture {
  snapshot: SessionSnapshot;
  agents: ReportedAgentLocation[];
  agentCoverage: "available" | "no-running-sessions" | "incomplete";
  agentsChanged: boolean;
}
export function captureSessionView(filters: SessionFilters & { all?: boolean } = {}, host = defaultInventoryHost(), herdr = defaultHerdrSource(true)): Promise<SessionViewCapture> {
  return capture(filters, host, herdr, true);
}

function publicLocation(raw: SessionLocation): SessionLocation | undefined {
  const location = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, sessionDisplayText(value)]));
  if (["session", "workspaceId", "tabId", "paneId", "terminalId"].some(key => !location[key] || location[key] === "[withheld]")) return;
  return location as unknown as SessionLocation;
}

interface DashboardDetails {
  processCoverage: SessionSnapshot["coverage"];
  topologyComplete: boolean;
  elapsed: Map<string, number>;
  activity: Map<string, HerdrActivityObservation>;
}
/** Internal capture for the minimized project projection; never returned by
 * either existing dashboard route or serialized into ppa-sessions/v1. */
export async function captureDashboardSessionDetails(host: InventoryHost, herdr = defaultHerdrSource(true), timing = readSessionElapsedClock) {
  const details: DashboardDetails = { processCoverage: { complete: false, reasons: [], candidatesObserved: 0, diagnosticsOmitted: 0 },
    topologyComplete: false, elapsed: new Map(), activity: new Map() };
  const { snapshot } = await capture({}, host, herdr, false, { timing, details });
  return { snapshot, ...details };
}

async function capture(filters: SessionFilters & { all?: boolean }, host: InventoryHost, herdr: HerdrSource, includeAgents: boolean,
  dashboard?: { timing: () => SessionElapsedClock | null; details: DashboardDetails }): Promise<SessionViewCapture> {
  const started = host.clock();
  const processes = captureSessionProcesses(filters, host, started + 3000);
  const topology = await captureHerdrLocations(processes.anchors, herdr, host.process, started + 8000, host.clock, includeAgents, dashboard !== undefined);
  if (dashboard && processes.anchors.size && host.clock() < started + 8500) {
    let timing: SessionElapsedClock | null = null;
    try { timing = dashboard.timing(); } catch { /* elapsed is optional evidence */ }
    if (timing) for (const [id, anchor] of processes.anchors) {
      if (host.clock() >= started + 9000) break;
      const minutes = sessionElapsedMinutes(anchor, timing);
      if (minutes !== null) dashboard.details.elapsed.set(id, minutes);
    }
  }
  recheckSessionProcesses(processes, host, started + 10_000);
  const rows: SessionSnapshot["rows"] = [];
  let diagnosticsOmitted = 0;
  for (const row of processes.rows) {
    if (!filters.all && row.process.state !== "verified-open") { diagnosticsOmitted++; continue; }
    let mapping: SessionMapping = row.process.state === "verified-open" ? topology.mappings.get(row.deploymentId) ?? { state: "unknown", reason: "location-unverified" }
      : { state: "unknown", reason: "process-not-verified-open" };
    if ("location" in mapping) {
      // Keep protected socket identities and raw labels out of every public format.
      const location = publicLocation(mapping.location);
      mapping = location ? { ...mapping, location } : { state: "unknown", reason: "location-metadata-withheld" };
    }
    rows.push({ ...row, herdr: mapping });
    const activity = topology.dashboardActivity?.get(row.deploymentId);
    if (dashboard && mapping.state === "mapped" && activity) dashboard.details.activity.set(row.deploymentId, activity);
  }
  if (dashboard) {
    for (const id of dashboard.details.elapsed.keys()) if (!processes.anchors.has(id)) dashboard.details.elapsed.delete(id);
    const reasons = [...processes.reasons];
    if (processes.rows.some(row => row.process.state === "unverified")) reasons.push("process-liveness-unverified");
    dashboard.details.processCoverage = { complete: reasons.length === 0, reasons, candidatesObserved: processes.rows.length, diagnosticsOmitted };
    dashboard.details.topologyComplete = topology.complete;
  }
  const agents = topology.agents.flatMap(({ report, location }) => {
    const exposed = publicLocation(location);
    return exposed ? [{ location: exposed, report }] : [];
  });
  return { snapshot: { schemaVersion: "ppa-sessions/v1", capture: { startedAt: new Date(started).toISOString(), endedAt: new Date(host.clock()).toISOString() },
    scope: "local-linux-ppa-pi-existing-launch-evidence", filters: { ...filters, all: filters.all ?? false },
    coverage: { complete: processes.complete && topology.complete, reasons: [...new Set([...processes.reasons, ...topology.reasons])].sort(), candidatesObserved: processes.rows.length, diagnosticsOmitted }, rows },
    agents, agentCoverage: agents.length < topology.agents.length ? "incomplete" : topology.agentCoverage, agentsChanged: topology.agentsChanged };
}
