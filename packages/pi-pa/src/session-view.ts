import type { SessionSnapshot, SessionViewCapture } from "./session-capture.js";
import type { ReportedAgentLocation, SessionLocation } from "./session-herdr.js";

type InventoryRow = SessionSnapshot["rows"][number];
export interface AgentViewRow {
  session: InventoryRow | null;
  agent: ReportedAgentLocation | null;
  association: "mapped" | "qualified" | "ambiguous" | "unverified";
  current: boolean;
}

const locationKey = ({ session, workspaceId, tabId, paneId, terminalId }: SessionLocation) =>
  JSON.stringify([session, workspaceId, tabId, paneId, terminalId]);

export function agentLocation(row: AgentViewRow): SessionLocation | undefined {
  return row.agent?.location ?? (row.session && "location" in row.session.herdr ? row.session.herdr.location : undefined);
}

export function agentProject(row: AgentViewRow): string {
  return row.session?.repository ?? (row.agent?.report.reportedFolder ? `${row.agent.report.reportedFolder} (reported folder)` : "unknown");
}

/** Only the owner's same-window process/terminal match can associate a report.
 * Names, focused markers and folder hints are display-only. */
export function agentViewRows({ snapshot, agents }: SessionViewCapture, currentPiPid?: number): AgentViewRow[] {
  const byLocation = new Map<string, ReportedAgentLocation>(agents.map(agent => [locationKey(agent.location), agent]));
  const matchCounts = new Map<string, number>();
  for (const { herdr } of snapshot.rows) {
    if (!("location" in herdr)) continue;
    const key = locationKey(herdr.location);
    matchCounts.set(key, (matchCounts.get(key) ?? 0) + 1);
  }
  const currentCandidates = currentPiPid === undefined ? [] : snapshot.rows.filter(row =>
    row.process.state === "verified-open" && row.process.pid === currentPiPid);
  const current = currentCandidates.length === 1 ? currentCandidates[0] : undefined;
  const joined = new Set<string>();
  const rows: AgentViewRow[] = snapshot.rows.map(session => {
    const key = "location" in session.herdr ? locationKey(session.herdr.location) : undefined;
    const ambiguous = session.herdr.state === "ambiguous" || (key !== undefined && (matchCounts.get(key) ?? 0) > 1);
    const agent = !ambiguous && key ? byLocation.get(key) ?? null : null;
    if (agent && key) joined.add(key);
    return { session, agent, association: ambiguous ? "ambiguous" : session.herdr.state === "mapped" || session.herdr.state === "qualified" ? session.herdr.state : "unverified",
      current: session === current };
  });
  // Exact registry filters do not match advisory folders, and no identity is
  // assigned to a report merely because it is the only visible candidate.
  if (!snapshot.filters.deployment && !snapshot.filters.repo && !snapshot.filters.ticket) {
    for (const [key, agent] of byLocation) {
      if (!joined.has(key)) rows.push({ session: null, agent, association: (matchCounts.get(key) ?? 0) > 1 ? "ambiguous" : "unverified", current: false });
    }
  }
  return rows.sort((a, b) => {
    const compare = (pick: (row: AgentViewRow) => string) => pick(a).localeCompare(pick(b), "en");
    return Number(b.current) - Number(a.current) || compare(agentProject)
      || compare(row => { const location = agentLocation(row); return location ? locationKey(location) : ""; })
      || compare(row => row.session?.deploymentId ?? "");
  });
}

export function agentAssociation(row: AgentViewRow): string {
  if (row.association === "ambiguous") return "Ambiguous match; report not attributed to a deployment.";
  if (!row.session) return "No verified deployment association in this capture.";
  if (row.association === "qualified") return "Location observed with HerdR coverage incomplete; uniqueness is not established.";
  if (row.association === "mapped") return "Location matched by rechecked foreground process evidence.";
  switch (row.session.herdr.state) {
    case "unmatched": return "No foreground HerdR match (unmatched).";
    case "unknown":
      if (row.session.herdr.reason === "location-changed-or-unverified") return "HerdR location changed or could not be rechecked.";
      if (row.session.herdr.reason === "herdr-coverage-incomplete") return "HerdR location unknown; collection was incomplete.";
      return "HerdR location not verified.";
    default: return "No unique HerdR location established.";
  }
}

export function agentProcess(row: AgentViewRow): string {
  const session = row.session;
  if (!session) return "unknown";
  const process = session.process;
  return process.state === "verified-open" ? `verified-open (PID ${process.pid})`
    : `${process.state} (${process.reason}; candidate:${session.candidatePid ?? "unknown"})`;
}

export function agentFocus(row: AgentViewRow): string {
  return row.agent?.report.focused === true ? "focused" : row.agent?.report.focused === false ? "not focused" : "unknown";
}

export function agentCoverageMessages(view: SessionViewCapture): string[] {
  const lines: string[] = [];
  if (view.agentCoverage === "no-running-sessions") lines.push("No running local HerdR sessions were found. Verified PPA processes can still be listed.");
  if (view.agentCoverage === "incomplete") lines.push("HerdR collection was incomplete or unavailable. Missing rows and locations do not prove an agent exited.");
  if (view.agentsChanged) lines.push("Some agent reports changed or could not be rechecked; those reports are not shown.");
  const { coverage } = view.snapshot;
  if (!coverage.complete) {
    if (coverage.reasons.some(reason => /^(process-(?:recheck-)?budget|registry-candidate|invalid-deployment)/.test(reason))) {
      lines.push("The deployment check did not cover every candidate; more PPA processes may be open.");
    }
    if (coverage.reasons.includes("repository-keys-unavailable")) lines.push("Repository keys could not be read; project names may be unknown.");
    lines.push(`Coverage details: ${coverage.reasons.join(", ")}.`);
  }
  return lines;
}

export function formatAgentDetails(row: AgentViewRow): string[] {
  const location = agentLocation(row), session = row.session;
  return [
    `Project: ${agentProject(row)}`,
    `Agent: ${row.agent?.report.label ?? "unknown"}${row.current ? " (current Pi)" : ""}`,
    `HerdR-reported activity: ${row.agent?.report.activity ?? "unknown"}`,
    `HerdR-reported focus: ${agentFocus(row)}`,
    `HerdR session: ${location?.session ?? "unknown"}`,
    `Workspace: ${location?.workspaceId ?? "unknown"}${location?.workspaceLabel ? ` (${location.workspaceLabel})` : ""}`,
    `Tab: ${location?.tabId ?? "unknown"}${location?.tabLabel ? ` (${location.tabLabel})` : ""}`,
    `Pane: ${location?.paneId ?? "unknown"}`,
    `Terminal: ${location?.terminalId ?? "unknown"}`,
    `Deployment: ${session?.deploymentId ?? "unknown"}`,
    `Ticket: ${session?.ticket ?? "unknown"}`,
    `Team / mode: ${session?.team ?? "unknown"} / ${session?.mode ?? "unknown"}`,
    `Registry status: ${session?.registryStatus ?? "unknown"}`,
    `Process liveness: ${agentProcess(row)}`,
    `Deployment started: ${session?.startedAt ?? "unknown"}`,
    agentAssociation(row),
  ];
}
