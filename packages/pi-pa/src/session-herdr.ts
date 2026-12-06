import type { ProcessFingerprint } from "@pa-platform/pa-core";
import type { HerdrEndpoint, HerdrPane, HerdrReportedAgent, HerdrSource } from "./session-herdr-source.js";
import { sameFingerprint, type ProcessReader } from "./session-process.js";

export interface SessionLocation extends HerdrPane { session: string }
export type SessionMapping =
  | { state: "mapped" | "qualified"; location: SessionLocation }
  | { state: "ambiguous" | "unmatched" | "unknown"; reason: string };
export type ReportedAgentLocation = { location: SessionLocation; report: HerdrReportedAgent };
export interface HerdrActivityObservation {
  state: Exclude<HerdrReportedAgent["activity"], "unknown">;
  observedAt: string;
}
export interface HerdrCapture {
  mappings: Map<string, SessionMapping>; complete: boolean; reasons: string[];
  dashboardActivity?: Map<string, HerdrActivityObservation>;
  agents: ReportedAgentLocation[];
  agentCoverage: "available" | "no-running-sessions" | "incomplete";
  agentsChanged: boolean;
}
interface Lineage { members: ProcessFingerprint[]; complete: boolean; jobControl: unknown[] }
function lineage(anchor: ProcessFingerprint, read: ProcessReader): Lineage {
  const members: ProcessFingerprint[] = [], seen = new Set<number>(), jobControl: unknown[] = []; let pid = anchor.pid;
  let childTty: number | undefined;
  for (let depth = 0; pid > 0 && depth < 64 && !seen.has(pid); depth++) {
    seen.add(pid); const observation = read(pid);
    if (observation.kind !== "present" || ["Z", "X", "x"].includes(observation.state)
      || (depth === 0 && !sameFingerprint(anchor, observation.fingerprint))) return { members: [], complete: false, jobControl };
    const control = observation.jobControl;
    if (!control) return { members: [], complete: false, jobControl };
    // Do not cross a background job-control boundary or attribute detached work
    // to an interactive ancestor. A separate foreground PTY remains supported.
    if ((control.tty !== 0 && control.group !== control.foregroundGroup) || (childTty === 0 && control.tty !== 0)) return { members, complete: true, jobControl };
    jobControl.push(control); childTty = control.tty;
    members.push(observation.fingerprint); pid = observation.parentPid;
  }
  return { members, complete: pid === 0, jobControl };
}
function sameLineage(a: Lineage, b: Lineage): boolean {
  return JSON.stringify(a.jobControl) === JSON.stringify(b.jobControl) && a.members.length === b.members.length && a.members.every((fp, i) => sameFingerprint(fp, b.members[i]!));
}
const scope = (endpoint: HerdrEndpoint) => JSON.stringify([endpoint.name, endpoint.socketPath, endpoint.identity]);
interface Hit { endpoint: HerdrEndpoint; pane: HerdrPane; foreground: ProcessFingerprint }
function locationOf(session: string, { workspaceId, workspaceLabel, tabId, tabLabel, paneId, terminalId }: HerdrPane): SessionLocation {
  return { session, workspaceId, workspaceLabel, tabId, tabLabel, paneId, terminalId };
}

/** Fixed, bounded read concurrency, not one unbounded promise per pane. */
async function eachBounded<T>(items: T[], visit: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
    while (next < items.length) await visit(items[next++]!);
  }));
}

/** Read-only, same-window projection. No CWD/title joins, cached matches or activity inference. */
export async function captureHerdrLocations(anchors: Map<string, ProcessFingerprint>, source: HerdrSource, read: ProcessReader, deadline: number, clock = Date.now, includeAgents = false, includeDashboardActivity = false): Promise<HerdrCapture> {
  const mappings = new Map<string, SessionMapping>(), reasons = new Set<string>();
  const agents: ReportedAgentLocation[] = [];
  const observedAgents = new Map<HerdrEndpoint, HerdrPane[]>();
  if (!anchors.size && !includeAgents) return { mappings, complete: true, reasons: [], agents, agentCoverage: "available", agentsChanged: false };
  const initial = new Map([...anchors].map(([key, anchor]) => [key, lineage(anchor, read)]));
  if ([...initial.values()].some(chain => !chain.complete)) reasons.add("process-lineage-incomplete");
  // Discovery cannot consume the entire observation window and starve direct
  // rechecks. Keep the last third of the remaining budget for verification.
  const remaining = Math.max(0, deadline - clock());
  const discoveryDeadline = deadline - Math.ceil(remaining / 3);
  let roster;
  try { roster = await source.roster(discoveryDeadline); } catch { roster = { endpoints: [], complete: false, reasons: ["herdr-roster-unavailable"] }; }
  for (const reason of roster.reasons) reasons.add(reason);
  if (!roster.complete) reasons.add("herdr-coverage-incomplete");
  const hits = new Map<string, Hit[]>();
  let panesObserved = 0;
  for (const endpoint of roster.endpoints) {
    if (clock() >= discoveryDeadline) { reasons.add("herdr-budget-exhausted"); break; }
    let panes: HerdrPane[];
    try { panes = await source.snapshot(endpoint, discoveryDeadline); } catch { reasons.add("herdr-snapshot-unavailable"); continue; }
    const selected = panes.slice(0, Math.max(0, 1024 - panesObserved));
    if (selected.length < panes.length) reasons.add("herdr-pane-budget-exhausted");
    panesObserved += selected.length;
    if (includeAgents) {
      const reported = selected.filter(pane => pane.reportedAgent);
      if (reported.length) observedAgents.set(endpoint, reported);
    }
    if (!anchors.size) continue;
    await eachBounded(selected, async pane => {
      if (clock() >= discoveryDeadline) { reasons.add("herdr-pane-budget-exhausted"); return; }
      let foreground: number[];
      try { foreground = await source.foreground(endpoint, pane.paneId, discoveryDeadline); } catch { reasons.add("herdr-process-info-unavailable"); return; }
      for (const pid of new Set(foreground)) {
        // Recycled pane foreground PIDs cannot match an old ancestry sample.
        const observed = read(pid);
        if (observed.kind !== "present" || ["Z", "X", "x"].includes(observed.state)) { reasons.add("herdr-foreground-unverified"); continue; }
        for (const [key, chain] of initial) {
          if (!chain.members.some(fp => sameFingerprint(fp, observed.fingerprint))) continue;
          const list = hits.get(key) ?? [];
          if (!list.some(hit => scope(hit.endpoint) === scope(endpoint) && hit.pane.paneId === pane.paneId)) list.push({ endpoint, pane, foreground: observed.fingerprint });
          hits.set(key, list);
        }
      }
    });
  }
  // Every reported match needs a second topology/foreground/lineage read. A
  // competing first observation that cannot settle withholds the location.
  const stable = new Map<string, Hit[]>(), unsettled = new Set<string>();
  // Share the in-flight topology recheck as well as its result. Concurrent hits
  // in one endpoint must not create repeated independent snapshot requests.
  const snapshots = new Map<string, Promise<{ panes: Map<string, HerdrPane>; observedAt: number }>>();
  const stableActivity = new Map<Hit, HerdrActivityObservation>();
  const recheck = (endpoint: HerdrEndpoint) => {
    const key = scope(endpoint);
    let result = snapshots.get(key);
    if (!result) {
      result = source.snapshot(endpoint, deadline).then(panes => ({ panes: new Map(panes.map(pane => [pane.paneId, pane])), observedAt: clock() }));
      snapshots.set(key, result);
    }
    return result;
  };
  const sameLocation = (endpoint: HerdrEndpoint, first: HerdrPane, next: HerdrPane) =>
    JSON.stringify(locationOf(endpoint.name, first)) === JSON.stringify(locationOf(endpoint.name, next));
  await eachBounded([...hits], async ([key, list]) => {
    for (const hit of list) {
      if (clock() >= deadline) { unsettled.add(key); reasons.add("herdr-recheck-budget-exhausted"); continue; }
      try {
        const latest = await recheck(hit.endpoint);
        const pane = latest.panes.get(hit.pane.paneId);
        if (!pane || !sameLocation(hit.endpoint, hit.pane, pane)) throw new Error();
        const pids = await source.foreground(hit.endpoint, pane.paneId, deadline);
        const observed = read(hit.foreground.pid), chain = lineage(anchors.get(key)!, read);
        if (!pids.includes(hit.foreground.pid) || observed.kind !== "present" || !sameFingerprint(observed.fingerprint, hit.foreground)
          || ["Z", "X", "x"].includes(observed.state) || !sameLineage(initial.get(key)!, chain)) throw new Error();
        stable.set(key, [...(stable.get(key) ?? []), hit]);
        const activity = pane.reportedAgent?.activity;
        if (includeDashboardActivity && activity && activity !== "unknown" && latest.observedAt < deadline
          && hit.pane.reportedAgent?.label === pane.reportedAgent?.label && hit.pane.reportedAgent?.activity === activity) {
          stableActivity.set(hit, { state: activity, observedAt: new Date(latest.observedAt).toISOString() });
        }
      } catch { unsettled.add(key); reasons.add("herdr-match-changed-or-unavailable"); }
    }
  });
  // Recheck observations that have no matching launch evidence too. Use the
  // latest reported activity; a state/focus change is not a terminal replacement.
  let agentsChanged = false;
  const agentReports: Array<ReportedAgentLocation & { endpointScope: string }> = [];
  await eachBounded([...observedAgents], async ([endpoint, panes]) => {
    try {
      if (clock() >= deadline) throw new Error();
      const { panes: latest } = await recheck(endpoint);
      for (const first of panes) {
        const next = latest.get(first.paneId);
        if (!next?.reportedAgent || !sameLocation(endpoint, first, next)) { agentsChanged = true; continue; }
        agentReports.push({ endpointScope: scope(endpoint), location: locationOf(endpoint.name, next), report: next.reportedAgent });
      }
    } catch { agentsChanged = true; }
  });
  // Roster churn prevents claiming uniqueness across previously inspected owners.
  let finalScopes: Set<string> | undefined;
  try {
    const final = await source.roster(deadline);
    for (const reason of final.reasons) reasons.add(reason);
    if (!final.complete || JSON.stringify(roster.endpoints.map(scope).sort()) !== JSON.stringify(final.endpoints.map(scope).sort())) reasons.add("herdr-roster-changed-or-incomplete");
    finalScopes = new Set(final.endpoints.map(scope));
    for (const [key, list] of stable) if (list.some(hit => !finalScopes!.has(scope(hit.endpoint)))) unsettled.add(key);
  } catch { reasons.add("herdr-roster-unavailable"); }
  const dashboardActivity = new Map<string, HerdrActivityObservation>();
  const paneScope = (hit: Hit) => JSON.stringify([scope(hit.endpoint), hit.pane.paneId, hit.pane.terminalId]);
  const matchesPerPane = new Map<string, number>();
  if (includeDashboardActivity && !reasons.size) {
    for (const list of stable.values()) for (const hit of list) {
      const key = paneScope(hit);
      matchesPerPane.set(key, (matchesPerPane.get(key) ?? 0) + 1);
    }
  }
  for (const [key] of anchors) {
    const list = stable.get(key) ?? [];
    if (unsettled.has(key)) mappings.set(key, { state: "unknown", reason: "location-changed-or-unverified" });
    else if (list.length > 1) mappings.set(key, { state: "ambiguous", reason: "multiple-scoped-process-matches" });
    else if (list.length === 1) {
      const hit = list[0]!;
      mappings.set(key, { state: reasons.size ? "qualified" : "mapped", location: locationOf(hit.endpoint.name, hit.pane) });
      const activity = stableActivity.get(hit);
      if (activity && matchesPerPane.get(paneScope(hit)) === 1) dashboardActivity.set(key, activity);
    } else mappings.set(key, reasons.size ? { state: "unknown", reason: "herdr-coverage-incomplete" } : { state: "unmatched", reason: "no-foreground-ancestry-match" });
  }
  for (const { endpointScope, ...agent } of agentReports) {
    if (finalScopes?.has(endpointScope)) agents.push(agent);
    else agentsChanged = true;
  }
  const agentCoverage = reasons.size || agentsChanged ? "incomplete" : roster.endpoints.length ? "available" : "no-running-sessions";
  return { mappings, complete: reasons.size === 0, reasons: [...reasons].sort(), agents, agentCoverage, agentsChanged,
    ...(includeDashboardActivity && { dashboardActivity }) };
}
