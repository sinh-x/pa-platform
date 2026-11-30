import { captureSessionProcesses, defaultInventoryHost, recheckSessionProcesses, sessionDisplayText, type InventoryHost, type SessionFilters, type SessionRow } from "./session-inventory.js";
import { captureHerdrLocations, type ReportedAgentLocation, type SessionLocation, type SessionMapping } from "./session-herdr.js";
import { defaultHerdrSource, type HerdrSource } from "./session-herdr-source.js";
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

// Additional observations are internal to human views, never serialized into
// ppa-sessions/v1, consumed by the dashboard, or used as control credentials.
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

async function capture(filters: SessionFilters & { all?: boolean }, host: InventoryHost, herdr: HerdrSource, includeAgents: boolean): Promise<SessionViewCapture> {
  const started = host.clock();
  const processes = captureSessionProcesses(filters, host, started + 3000);
  const topology = await captureHerdrLocations(processes.anchors, herdr, host.process, started + 8000, host.clock, includeAgents);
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
