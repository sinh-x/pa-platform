import { formatBoundedFiveFieldDiagnostic, isCanonicalTicketId, type CliIo } from "@pa-platform/pa-core";
import { captureSessions, captureSessionView, type SessionViewCapture } from "./session-capture.js";
import { agentAssociation, agentCoverageMessages, agentFocus, agentLocation, agentProcess, agentProject, agentViewRows } from "./session-view.js";
import { sessionDisplayText, type SessionFilters } from "./session-inventory.js";

export const SESSIONS_USAGE = `Usage: ppa sessions [--all] [--json] [--deployment ID] [--ticket ID] [--repo KEY]

List local PPA/Pi processes and HerdR reports labelled ppa-pi, sorted by project and location.
HerdR activity and focus are reports, not proof of deployment identity or task progress.
Open means the process was alive. Registry status is a separate recorded fact.
Each call reads fresh evidence. Locations describe an observation window, not a lock.
In managed foreground Pi, press Alt+A or run /pa-agent-context for the same read-only view.
For the separate local web dashboard: ppa sessions dashboard --help (explicit listener).

Options:
  --all              Include exited, mismatched and unverified candidate diagnostics
  --json             Emit the unchanged ppa-sessions/v1 process inventory (no report-only rows)
  --deployment ID    Exact deployment ID (d- plus six lowercase hex digits)
  --ticket ID        Exact current ticket ID
  --repo KEY         Exact canonical registered repository key (not a path)
  --help, -h         Show this help without collection

Filters intersect and only match registry-backed rows. A reported folder is a
hint, not a repository key. Non-HerdR processes remain visible. Qualified
locations mean HerdR coverage was incomplete, not a unique location claim.
Existing launch evidence is required; missing records are never backfilled.
Budgets: 10,000 candidates, 64 HerdR sessions, 1,024 panes; nominal 10-second window.
HerdR protocol 22 only. Bounds, unavailable sources and diagnostics are explicit.
No terminal content, arguments, environment, objectives or socket paths are output.
No session control, lifecycle repair or registry writes are performed.`;
interface Options extends SessionFilters { all: boolean; json: boolean }
export function parseSessionsArgs(args: string[]): Options | "help" | null {
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) return "help";
  const options: Options = { all: false, json: false }, seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!; if (seen.has(arg)) return null; seen.add(arg);
    if (arg === "--all") options.all = true;
    else if (arg === "--json") options.json = true;
    else if (["--deployment", "--ticket", "--repo"].includes(arg)) {
      const value = args[++i]; if (!value || value.length > 128 || sessionDisplayText(value) !== value) return null;
      if (arg === "--deployment" && /^d-[a-f0-9]{6}$/.test(value)) options.deployment = value;
      else if (arg === "--ticket" && isCanonicalTicketId(value)) options.ticket = value;
      else if (arg === "--repo" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) options.repo = value;
      else return null;
    } else return null;
  }
  return options;
}
export function sessionsFailure(kind: "usage" | "registry"): string {
  return `${kind === "usage" ? "Session inventory not started: invalid options." : "Session inventory unavailable: local evidence could not be read."}\n` + formatBoundedFiveFieldDiagnostic({
    condition: kind === "usage" ? "The requested inventory was not collected" : "No inventory rows can be established for this capture",
    source: kind === "usage" ? "PPA sessions argument check" : "Existing local registry and inventory reader",
    reason: kind === "usage" ? "An option is unsupported, duplicated or missing a valid exact value" : "Required local metadata is missing, inaccessible, unstable or invalid; the precise infrastructure cause is unverified",
    correction: kind === "usage" ? "Read ppa sessions --help and correct the options. Impact: read-only. Actor: agent or operator. New approval: not required. Prerequisite: supported PPA CLI"
      : "Ask the PA runtime maintainer to inspect the existing local registry and runtime. Impact: none to ask. Actor: operator. New approval: not required to ask; repairs need their own authority. Prerequisite: retain existing evidence",
    resumeAction: kind === "usage" ? "After correcting options, repeat the read-only inventory request" : "Repeat the read-only inventory after the owning maintainer establishes readable local evidence; do not reset or reconcile records with this command",
  });
}
/** Pure plain-text presentation: verified processes plus separately labelled reports. */
export function formatSessions(view: SessionViewCapture): string {
  const { snapshot } = view;
  const rows = agentViewRows(view);
  const open = rows.filter(row => row.session?.process.state === "verified-open").length;
  const reports = rows.filter(row => row.agent).length;
  const lines = [
    `Local PPA agents and sessions: ${open} verified-open, ${reports} reported by HerdR${snapshot.filters.all ? `, ${snapshot.rows.length - open} process diagnostics` : ""} (counts can overlap).`,
    `Observed: ${snapshot.capture.startedAt} to ${snapshot.capture.endedAt}`,
    "HerdR activity is not task progress. Open means alive at capture; registry status is separate.",
  ];
  const activeFilters = Object.entries(snapshot.filters).filter(([key]) => key !== "all");
  if (activeFilters.length) lines.push(`Filters: ${activeFilters.map(([key, value]) => `${key}=${value}`).join(", ")}. Reports without a matching deployment are not shown.`);
  lines.push(...agentCoverageMessages(view));
  if (snapshot.coverage.diagnosticsOmitted) lines.push("Use ppa sessions --all to inspect omitted candidates; missing launch evidence is not proof of exit.");
  if (!rows.length) lines.push("No matching agents or sessions are shown. No action is required; remove filters or use --all for a broader view.");
  for (const row of rows) {
    const location = agentLocation(row), session = row.session;
    lines.push("", `${agentProject(row)} | Agent: ${row.agent?.report.label ?? "unknown"} | HerdR activity: ${row.agent?.report.activity ?? "unknown"} | HerdR focus: ${agentFocus(row)}`,
      location ? `  HerdR: ${location.session} / workspace ${location.workspaceId} / tab ${location.tabId} / pane ${location.paneId} (terminal ${location.terminalId})` : "  HerdR location: unknown",
      `  Deployment: ${session?.deploymentId ?? "unknown"} | Ticket: ${session?.ticket ?? "unknown"} | Team/mode: ${session?.team ?? "unknown"}/${session?.mode ?? "unknown"}`,
      `  Registry: ${session?.registryStatus ?? "unknown"} | Process: ${agentProcess(row)} | Started: ${session?.startedAt ?? "unknown"}`,
      `  ${agentAssociation(row)}`);
  }
  lines.push("", "Run ppa sessions again to refresh, or ppa sessions --help for filters and usage.");
  return lines.join("\n");
}
export async function runSessionsCommand(args: string[], io: Required<CliIo>, captures: {
  view?: typeof captureSessionView; machine?: typeof captureSessions;
} = {}): Promise<number> {
  const options = parseSessionsArgs(args);
  if (options === "help") { io.stdout(SESSIONS_USAGE); return 0; }
  if (!options) { io.stderr(sessionsFailure("usage")); return 1; }
  try {
    const { json, ...filters } = options;
    const text = json ? JSON.stringify(await (captures.machine ?? captureSessions)(filters))
      : formatSessions(await (captures.view ?? captureSessionView)(filters));
    io.stdout(text); return 0;
  } catch { io.stderr(sessionsFailure("registry")); return 1; }
}
