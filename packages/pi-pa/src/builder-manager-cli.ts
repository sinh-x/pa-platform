import { BuilderManagerOwner, type ManagerState } from "./builder-manager-owner.js";
import { managerDiagnostic, managerTicket } from "./builder-manager.js";
import { formatBoundedFiveFieldDiagnostic } from "@pa-platform/pa-core";
import { inspectCapabilityStartup, isStartupDeploymentId } from "./builder-manager-startup.js";

const startupUsage = "ppa pi builder-manager startup --deployment <d-ID> [--json]";
export const BUILDER_MANAGER_USAGE = "Pi-only: ppa pi builder-manager status --repo <key> --ticket <ID> [--json] (read-only Manager coordination).\n" + startupUsage + " (read-only startup evidence for the exact Manager, Implement or Rogue-One attempt).";
type Startup = ReturnType<typeof inspectCapabilityStartup>;
function formatStartup(view: Startup): string {
  const { launch, observation } = view;
  const summary = [
    launch ? `Launch: ${launch.route}, selected foreground Pi ${launch.piVersion} (${launch.piBuild}), PPA ${launch.ppaVersion} (${launch.ppaBuild}).`
      : `Launch selection: ${view.launchState}.`,
    ...(launch ? [`Config: ${launch.configSource} ${launch.configSelectionSha256}.`,
      `Tools: ${launch.toolDefault}; Pi project settings override profile defaults where launch flags do not select a stricter route.`,
      `Explicit omissions: ${launch.omissions.join(", ") || "none recorded"}; Pi tool exclusions: ${launch.excludedTools.join(", ") || "none passed"}.`,
      `Selected native skills: ${launch.selectedNativeSkills.join(", ") || "none"} (launch selection, not a runtime load observation).`] : []),
    `Factory registrations: ${observation ? observation.factoryRegistered.join(", ") || "none" : "not observed"}.`,
    `Pi registered: ${observation?.sessionRegistered?.join(", ") ?? "not observed"}.`,
    `Pi active at session start: ${observation?.active?.join(", ") ?? "not observed"}.`,
    `Read-only CLI: ${startupUsage}. Manager coordination status remains a separate query.`,
  ].map(line => line.replace(/: \.$/, ": none.")).join("\n");
  if (observation?.active?.length && observation.gate !== "manager-binding-unverified") {
    return `${view.deploymentId}: Startup tools were observed. This does not admit an operation.\n${summary}`;
  }
  const binding = observation?.gate === "manager-binding-unverified", empty = observation?.active?.length === 0;
  const headline = empty ? "Startup offered no model tools.\n" : "Startup tool exposure could not be verified.\n";
  return `${view.deploymentId}: ${headline}` + formatBoundedFiveFieldDiagnostic({
    condition: empty ? "Pi's tool list was empty at the observed session start" : "No verified tool list is available for this attempt",
    source: binding ? "Native Manager caller binding" : "Selected Pi startup observation",
    reason: binding ? "The session could not verify its Manager binding; no Manager work is admitted by this observation"
      : empty && launch?.toolDefault === "all-disabled" ? "The launcher selected Pi's all-tools disable flag, which also excludes extension tools"
      : empty ? "No tool was active at the observation point; the exact reason is unproven" : "The observation is absent or unverified; this does not prove an empty tool list or a binding denial",
    correction: `Inspect the exact record with ppa pi builder-manager startup --deployment ${view.deploymentId} --json and share the verified blocker with the PPA runtime owner. Impact: read-only. Actor: operator. New approval: not required to inspect. Prerequisite: preserve original records and selected build`,
    resumeAction: "Use the original attempt's evidence to establish the blocker before requesting another launch. A launch rechecks admission; protected phase custody is separate",
  }, 1700);
}
const summaries: Record<ManagerState, string> = {
  unbound: "No active Manager binding was found.",
  "bound-to-caller": "This Manager owns coordination.",
  "live-contention": "A Manager is still running. Wait for it to finish before requesting coordination.",
  "proven-stale": "The previous Manager is no longer running. A foreground request must recheck ownership; this does not release any writer.",
  unknown: "Manager ownership could not be verified. Preserve the original records and ask the runtime owner to inspect them.",
};
export function runBuilderManagerStatus(args: string[], io: { stdout(value: string): void; stderr(value: string): void } = { stdout: (s: string) => process.stdout.write(`${s}\n`), stderr: (s: string) => process.stderr.write(`${s}\n`) }): number {
  if (!args.length || args.length === 1 && args[0] === "--help" || args.length === 2 && args[0] === "status" && args[1] === "--help") {
    io.stdout(BUILDER_MANAGER_USAGE); return 0;
  }
  if (args[0] === "startup") {
    if (args.length === 2 && args[1] === "--help") { io.stdout(startupUsage); return 0; }
    // Keep this grammar separate from status: neither repo/ticket nor current
    // binding is used to infer the original deployment.
    const flags = args.slice(1).filter(arg => arg !== "--json");
    try {
      if (flags.length !== 2 || flags[0] !== "--deployment" || !isStartupDeploymentId(flags[1]) || args.length > 4) throw new Error();
      const view = inspectCapabilityStartup(flags[1]);
      io.stdout(args.includes("--json") ? JSON.stringify(view) : formatStartup(view));
      return 0;
    } catch {
      io.stderr("Startup lookup not completed.\n" + formatBoundedFiveFieldDiagnostic({
        condition: "The requested original attempt could not be inspected", source: "Pi startup lookup",
        reason: "The lookup requires one exact deployment ID and accepts only an optional JSON flag",
        correction: `Use ${startupUsage}. Impact: read-only. Actor: operator. New approval: not required. Prerequisite: identify the original deployment, not a later run`,
        resumeAction: "Repeat only the read-only lookup with the original deployment ID",
      }));
      return 1;
    }
  }
  try {
    if (args[0] !== "status") throw new Error();
    const input = new Map<string, string>();
    for (let i = 1; i < args.length; i++) {
      const key = args[i]!, value = key === "--json" ? "1" : args[++i];
      if (!value || value.startsWith("--") || !["--repo", "--ticket", "--json"].includes(key) || input.has(key)) throw new Error();
      input.set(key, value);
    }
    const repo = input.get("--repo"), ticket = input.get("--ticket");
    if (!repo || !/^[a-z][a-z0-9._-]{0,127}$/.test(repo)) throw new Error();
    const status = new BuilderManagerOwner(managerTicket(repo, ticket)).status();
    io.stdout(input.has("--json") ? JSON.stringify(status) : `${status.ticket}: ${summaries[status.state]}`);
    return 0;
  } catch { io.stderr(managerDiagnostic("launch")); return 1; }
}
