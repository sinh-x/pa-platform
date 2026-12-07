import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { formatBoundedFiveFieldDiagnostic, type CliIo } from "@pa-platform/pa-core";
import { startSessionDashboard } from "./session-dashboard-server.js";

export const DASHBOARD_USAGE = `Usage: ppa sessions dashboard --port PORT [--raw-diffs]

Start a dedicated local PPA/Pi dashboard in the foreground.
  --port PORT   Required numeric port from 1 through 65535 on 127.0.0.1 only
  --raw-diffs   Allow unscreened committed patches in a browser tab you unlock.
                Run from a private terminal outside a PA deployment; enter a
                locally generated 64-character lowercase hex key when prompted.
  --help, -h    Show help without listening or collecting

Open the printed local address yourself; no browser is launched.
Initial page load captures once; Refresh observations reads fresh evidence.
Opening or refreshing Worktrees may update Treehouse pool metadata for the
selected repository. It does not acquire, return or repair worktrees.
Exact deployment/ticket/repository filters, candidate diagnostics and grouping
are available in the page. Open means alive, not actively working.
The page labels incomplete coverage and captures at least 60 seconds old as stale.
Ordinary dashboard reads trust local OS processes. Raw patches require the key.
Browser Host and origin checks alone are not user authentication.
Do not proxy, publish or forward this port, or use it on an untrusted shared host.
No session controls, terminal content, session lifecycle reconciliation or registry writes.
Press Ctrl-C to close only this dashboard server, not displayed sessions.`;

export function parseDashboardArgs(args: string[]): number | { port: number; rawDiffs: true } | "help" | null {
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) return "help";
  const portArgs = args.filter(arg => arg !== "--raw-diffs"), raw = portArgs.length !== args.length;
  if (portArgs.length !== 2 || args.length !== 2 + Number(raw) || portArgs[0] !== "--port" || !/^[1-9][0-9]{0,4}$/.test(portArgs[1]!)) return null;
  const port = Number(portArgs[1]); return port > 65535 ? null : raw ? { port, rawDiffs: true } : port;
}
export function dashboardFailure(kind: "usage" | "listen"): string {
  return (kind === "usage" ? "Session dashboard not started: invalid options.\n" : "Session dashboard unavailable: its local listener could not be established or retained.\n") + formatBoundedFiveFieldDiagnostic({
    condition: kind === "usage" ? "No dashboard listener or inventory collection was started" : "This dashboard cannot serve observations; displayed sessions are not controlled",
    source: kind === "usage" ? "PPA dashboard argument check" : "Dedicated numeric-loopback dashboard listener",
    reason: kind === "usage" ? "Exactly one valid --port value is required; --raw-diffs is optional and may appear once" : "The selected port may be occupied or inaccessible; the precise infrastructure cause is unverified",
    correction: kind === "usage" ? "Read ppa sessions dashboard --help and select a valid explicit port. Impact: read-only. Actor: agent or operator. New approval: not required for help. Prerequisite: supported PPA CLI"
      : "Ask the runtime maintainer to inspect availability of the selected local port. Impact: none to ask. Actor: operator. New approval: not required to ask; repairs need their own authority. Prerequisite: preserve existing listeners; do not stop unrelated services",
    resumeAction: kind === "usage" ? "After correcting the options, repeat the explicit dashboard start request; it opens a local listener, never displayed sessions"
      : "Start this dashboard again only after a usable local port is established; no registry reconciliation or session restart is needed",
  });
}
type RawSetup = { state: "authorized"; digest: string } | { state: "terminal" | "key" };
export function rawDashboardFailure(kind: "terminal" | "key"): string {
  return "Raw diff dashboard not started: the browser unlock could not be set up.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "No raw diff listener was opened",
    source: "Private terminal setup for the review key",
    reason: kind === "terminal" ? "Raw review requires a private interactive terminal outside a PA deployment"
      : "Setup was cancelled or did not receive a 64-character lowercase hex key",
    correction: "Start from a private terminal and paste a locally generated 64-character lowercase hex key when asked. Impact: read-only local listener. Actor: operator. New approval: not required. Prerequisite: trusted terminal and browser on this host",
    resumeAction: "Retry the explicit --raw-diffs start. Without that flag, the dashboard keeps its normal screened previews",
  });
}
async function setupRawDiffKey(io: Required<CliIo>): Promise<RawSetup> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY || process.env["PA_DEPLOYMENT_ID"] !== undefined) return { state: "terminal" };
  // Read locally, with echo and readline history disabled. Neither the key nor
  // its digest enters any formatted output or command-line argument.
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await new Promise<string | null>(resolve => {
      terminal.once("line", resolve);
      terminal.once("close", () => resolve(null));
      terminal.once("SIGINT", () => resolve(null));
      timer = setTimeout(() => resolve(null), 120_000);
      io.stderr("Raw diff review is not running yet. Paste a locally generated 64-character lowercase hex key (input hidden), then press Enter.");
    });
    if (!value || !/^[a-f0-9]{64}$/.test(value)) return { state: "key" };
    return { state: "authorized", digest: createHash("sha256").update(value).digest("hex") };
  } finally {
    clearTimeout(timer); terminal.close(); muted.destroy();
  }
}
/** Resource start is separate from the pure inventory route. Signal handlers close
 * only this listener and are removed when it closes; no process/session controls. */
export async function runSessionDashboardCommand(args: string[], io: Required<CliIo>, start: typeof startSessionDashboard = startSessionDashboard,
  setup: typeof setupRawDiffKey = setupRawDiffKey): Promise<number> {
  const options = parseDashboardArgs(args);
  if (options === "help") { io.stdout(DASHBOARD_USAGE); return 0; }
  if (options === null) { io.stderr(dashboardFailure("usage")); return 1; }
  const port = typeof options === "number" ? options : options.port;
  let digest: string | undefined;
  if (typeof options !== "number") {
    try {
      const raw = await setup(io);
      if (raw.state !== "authorized") { io.stderr(rawDashboardFailure(raw.state)); return 1; }
      digest = raw.digest;
    } catch { io.stderr(rawDashboardFailure("key")); return 1; }
  }
  try {
    const server = await start({ port, ...(digest && { rawDiffKeyDigest: digest }) });
    const address = server.address();
    if (!address || typeof address === "string") { server.close(); throw new Error("unavailable"); }
    const stop = () => { server.closeAllConnections(); server.close(); };
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
    server.once("close", () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); });
    server.on("error", () => { io.stderr(dashboardFailure("listen")); process.exitCode = 1; stop(); });
    const review = digest ? "Diffs stay screened until you unlock Raw diff review in a Branch Details tab. Do not forward or publish this port."
      : "Local processes are trusted; there is no separate user authentication. Do not forward or publish this port.";
    io.stdout(`Local session dashboard listening at http://127.0.0.1:${address.port}/\nOpen this address manually. Worktrees may update Treehouse pool metadata; other views only read.\n${review}\nPress Ctrl-C to close only this dashboard server. No displayed session is controlled.`);
    return 0;
  } catch { io.stderr(dashboardFailure("listen")); return 1; }
}
