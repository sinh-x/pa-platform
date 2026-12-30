import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import { loadTeamConfig } from "../teams/index.js";
import { resolveDeployMode } from "./control.js";
import { currentInventory } from "./agy-inventory.js";
import { agyIntent, selectAgyModel } from "./agy-model.js";
import { agyArgv, checkSkipSupport, skipPermissions, skipWarning, type SkipSupport } from "./agy-permissions.js";
import { parseAgyOptions, resultNotice, undeclared, validContext, type DeclarationOwner, type AgyOptions } from "./agy-options.js";

const help = `Run a tracked Antigravity session in the current directory.
  pa run agy [--team NAME [--mode ID]] [--objective TEXT] [--ticket ID]
  pa run agy --headless (--team NAME or --objective TEXT) [options]
  pa-agy [options]     Same packaged PA adapter.

  --team NAME          Load team instructions and the configured default mode.
  --mode ID            Select a mode within the team. Managed workflows are unavailable.
  --ticket ID          Associate a ticket. Some modes require one.
  --model NAME         neon (default), carbon, hydrogen, helium or an exact listed variant.
  --effort LEVEL       low, medium (default), high, xhigh or max. A family may use a lower level.
  --tracking-only      Optional compatibility flag for a live session.

PA hooks are absent. Ordinary native permissions apply. Use pa status with the deployment ID.
Headless output goes to a private headless.log.
${undeclared}

  --dry-run            Preview model selection without starting a job.
Only available in preview:
  --ticket-worktree    Propose a checkout for an explicit --ticket.
  --result answer-only Expect only an answer.
  --result-ref REF     Require a verified declaration. Live references are unavailable.
  --dangerously-skip-permissions
                       Propose an interactive or headless run that asks agy to approve every
                       tool permission request without prompting. Tools could then change or
                       expose anything agy can reach. Without this option nothing changes: ordinary
                       native permissions apply. PA also requests a dedicated helper for the run.
                       The helper is not a sandbox. Use only in an environment you have isolated.
                       PA does not check isolation. The preview checks that agy lists both options.
Choose at most one result option. Native argument passthrough is unavailable.`;

const problems = {
  options: ["Option check", "An option is unknown, repeated or missing a valid value. Native arguments are unsupported", "Compare the options with pa run agy --help"],
  result: ["Result declaration", "The result selection conflicts with the request or cannot be verified", "Ask the assignment owner to confirm required results. Keep any mandatory declaration"],
  tracking: ["Tracking option check", "A live session uses the current checkout and cannot verify result declarations", "Use --dry-run to preview checkout or result options without --tracking-only"],
  preview: ["Preview option check", "The compatibility flag --tracking-only selects a live session", "Use --dry-run by itself to preview the request"],
  objective: ["Objective check", "The objective contains a null character or exceeds 64 KiB", "Supply a shorter plain text objective without null characters"],
  team: ["Team and mode check", "The team or mode is unavailable or requires capabilities agy cannot verify", "Check the selected team and mode with the team owner"],
  context: ["Ticket and session check", "A mode needs a team, headless work needs a team or objective, and a ticket must be valid when supplied or required", "Compare the request with pa run agy --help and the selected mode’s ticket requirement"],
  worktree: ["Checkout check", "A ticket worktree needs an explicit --ticket even when a ticket is inherited", "Check the intended ticket ID"],
  model: ["Model settings", "PA could not read a valid model and effort pair. An explicit effort must agree with an exact variant", "Check selected settings and explicit effort against the listed variant"],
  inventory: ["Model inventory", "PA could not verify a complete listing from the same agy executable within 60 seconds", "Run agy models to check availability and response time"],
  selection: ["Model availability", "The exact variant is absent or the family has no supported level at or below the request", "Check the requested variant or family and level against the current inventory"],
  live: ["Permission option check", "Skipping permission requests is only available in preview. No live session can use it", "Use --dry-run without --tracking-only to preview the request"],
} as const;

function blocked(problem: keyof typeof problems, notice?: string) {
  const [source, reason, correction] = problems[problem];
  const diagnostic = formatBoundedFiveFieldDiagnostic({
    condition: "PA did not start an agy job" + (notice ? ". " + notice.replace(/\.$/, "") : ""),
    source, reason,
    correction: correction + ". Impact: " + (problem === "result" || problem === "inventory" ? "none" : "read-only") +
      ". Actor: operator. Approval: none. Prerequisite: the original request",
    resumeAction: "After correcting the request or its prerequisites, retry the command. PA checks the request again",
  });
  return { error: "agy session did not start.\n" + diagnostic };
}

const supportProblems = {
  changed: "The agy executable changed while PA checked it",
  timeout: "agy did not answer the help query within five seconds",
  failed: "The agy help query failed, or its output was over 64 KiB or not valid text",
  layout: "PA does not recognise the layout of the agy help output",
};

// Takes the closed cause only. Probe output never reaches this message.
function unsupported(support: Exclude<SkipSupport, "supported">) {
  const cause = typeof support === "string" ? supportProblems[support]
    : `The agy help output does not list ${support.missing.join(" or ")} in the form PA has verified`;
  return { error: "agy session did not start.\n" + formatBoundedFiveFieldDiagnostic({
    condition: "PA did not start an agy job",
    source: "Permission option support",
    reason: cause + `. PA cannot confirm support for ${skipPermissions}`,
    correction: "Check the output of agy --help with the installation owner. Impact: read-only. Actor: operator. " +
      "Approval: none. Prerequisite: access to the selected agy installation",
    resumeAction: "Retry the command once support is confirmed. PA repeats every check",
  }) };
}

function prepareAgy(options: AgyOptions, action: "launch" | "preview", owner?: DeclarationOwner) {
  let notice;
  try { notice = resultNotice(options, owner); } catch { return blocked("result"); }
  if (!notice) return blocked("result");
  if (options["dry-run"] && options["tracking-only"]) return blocked("preview");
  if (action === "preview" ? !options["dry-run"] : options["ticket-worktree"] || options.result || options["result-ref"]) {
    return blocked("tracking", notice);
  }
  if (options.objective && (options.objective.includes("\0") || Buffer.byteLength(options.objective) > 64 * 1024)) {
    return blocked("objective");
  }
  if (options["ticket-worktree"] && !options.ticket) return blocked("worktree");
  let team, mode;
  try {
    team = options.team ? loadTeamConfig(options.team, undefined, "tracked") : undefined;
    mode = team ? resolveDeployMode(team, options.mode) : undefined;
    if ((team && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(team.name)) ||
        mode?.document_profile !== undefined || mode?.capability_policy !== undefined ||
        mode?.session_kind === "managed" || mode?.requires?.length ||
        (mode?.require_ticket !== undefined && typeof mode.require_ticket !== "boolean")) return blocked("team");
  } catch { return blocked("team"); }
  if (!validContext(options, process.env.PA_TICKET_ID, !!mode?.require_ticket)) return blocked("context");
  let intent;
  try { intent = agyIntent(options, team, mode); } catch { return blocked("model"); }
  if (!intent) return blocked("model");
  const skip = !!options["dangerously-skip-permissions"];
  if (skip && action === "launch") return blocked("live", notice);
  let ids;
  try { ids = currentInventory(); } catch { return blocked("inventory"); }
  if (!ids) return blocked("inventory");
  const selected = selectAgyModel(intent, ids.ids);
  if (!selected) return blocked("selection");
  if (skip) {
    const support = checkSkipSupport(ids.executable);
    if (support !== "supported") return unsupported(support);
  }
  return { team, mode, intent, selected, executable: ids.executable, notice, skip };
}

export function planAgy(args: readonly string[], owner?: DeclarationOwner): { output: string } | { error: string } {
  if (args.length === 1 && ["help", "-h", "--help"].includes(args[0])) return { output: help };
  const options = parseAgyOptions(args);
  if (!options) return blocked("options");
  const plan = prepareAgy(options, "preview", owner);
  if ("error" in plan) return plan;
  const { team, intent, selected, notice, skip } = plan;
  const argv = ["agy", ...agyArgv(selected.model, !!options.headless, skip, "<private prompt>")];
  return { output: [
    `Proposed ${options.headless ? "headless" : "interactive"} agy session. No job started.`,
    notice,
    `Checkout: ${options["ticket-worktree"] ? "ticket worktree requested" : "current directory"}. No checkout change.`,
    team ? "Team settings selected. Context delivery is unverified." : "No team selected.",
    `Requested: ${intent.requested}, effort ${intent.level}.`,
    `Selected: ${selected.model}, effort ${selected.level}.`,
    ...(selected.level === intent.level ? [] : ["The requested level is unavailable. Preview uses the highest lower level in this family. Check the selection before relying on it."]),
    "Proposed command: " + argv.join(" "),
    "Review the selection. Applied effort is unverified. " +
      (skip ? skipWarning + " A live run with this option is not available yet." : "A live run uses native permissions without PA hooks."),
  ].join("\n") };
}

export async function runAgy(args: readonly string[]): Promise<number> {
  const options = parseAgyOptions(args);
  if (!options || options["dry-run"]) {
    const plan = planAgy(args);
    if ("error" in plan) { process.stderr.write(plan.error + "\n"); return 1; }
    process.stdout.write(plan.output + "\n");
    return 0;
  }
  const plan = prepareAgy(options, "launch");
  if ("error" in plan) { process.stderr.write(plan.error + "\n"); return 1; }
  const { team, mode, intent, selected, executable, notice } = plan;
  const { runAgyTracking } = await import("./agy-tracking.js");
  return runAgyTracking(options, executable, selected.model, [
    "PA tracking only. PA hooks and protection are absent. Ordinary native permissions apply.",
    "PA records deployment activity and headless output. Managed workflows are unavailable.",
    notice,
    `Requested: ${intent.requested}, effort ${intent.level}. Selected: ${selected.model}, effort ${selected.level}.`,
    ...(intent.level === selected.level ? [] : ["The requested level is unavailable. PA selected the highest lower level in the same family."]),
    "Applied effort is unverified.",
  ], team, mode);
}
