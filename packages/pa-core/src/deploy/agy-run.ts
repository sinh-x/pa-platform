import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import { loadTeamConfig } from "../teams/index.js";
import { resolveDeployMode } from "./control.js";
import { currentInventory } from "./agy-inventory.js";
import { agyIntent, selectAgyModel } from "./agy-model.js";
import { parseAgyOptions, resultNotice, undeclared, validContext, type DeclarationOwner, type AgyOptions } from "./agy-options.js";

const help = `Preview or explicitly track a direct agy session. Protected starts are disabled.
  pa run agy --tracking-only [--objective TEXT] [--ticket ID]
  pa run agy --tracking-only --headless --objective TEXT [--ticket ID]
  pa-agy --tracking-only [options]  (same packaged adapter)
  pa run agy --dry-run [--team NAME [--mode ID]] [--objective TEXT]
  pa run agy --dry-run --headless (--team NAME or --objective TEXT)
  pa-agy --dry-run [options]  (packaged PA adapter)

  --ticket ID          Supply a ticket when the mode requires one.
  --ticket-worktree    Propose a checkout for an explicit --ticket.
  --model NAME         neon (default), carbon, hydrogen, helium or an exact listed variant.
  --effort LEVEL       low, medium (default), high, xhigh or max. A family may use a lower level.
  --result answer-only Expect only an answer.
  --result-ref REF     Require a verified declaration. Live references are unavailable.
Choose at most one result option. If omitted for direct work:
${undeclared}

Tracking uses the current directory and ordinary native permissions. PA hooks are absent.
Headless output goes to a private headless.log. Clean exit records a partial outcome.
Team, mode, ticket-worktree, dry-run and result options cannot be combined with --tracking-only.
Preview checks agy models metadata only. Native options are refused.
Review the proposed selection. Safety checks and applied effort remain unverified.`;

const problems = {
  options: ["Option check", "An option is unknown, repeated or missing a valid value. Native arguments are unsupported", "Compare the options with pa run agy --help"],
  result: ["Result declaration", "The result selection conflicts with the request or cannot be verified", "Ask the assignment owner to confirm required results. Keep any mandatory declaration"],
  launch: ["Launch safety check", "PA has no verified protection for interactive or headless agy work. Both starts are disabled by default", "Ask the PA safety owner about launch qualification"],
  tracking: ["Tracking option check", "Tracking requires a direct current-directory request without preview, team, mode, worktree or result options", "Review the tracking syntax with pa run agy --help"],
  objective: ["Objective check", "Headless tracking needs an objective. Objective text must fit a native argument", "Supply a nonempty headless objective that fits a native command argument"],
  team: ["Team and mode check", "The team or mode is unavailable or requires capabilities agy cannot verify", "Check the selected team and mode with the team owner"],
  context: ["Ticket and session check", "A mode needs a team, headless work needs a team or objective, and a ticket must be valid when supplied or required", "Compare the request with pa run agy --help and the selected mode’s ticket requirement"],
  worktree: ["Checkout check", "A ticket worktree needs an explicit --ticket even when a ticket is inherited", "Check the intended ticket ID"],
  model: ["Model settings", "PA could not read a valid model and effort pair. An explicit effort must agree with an exact variant", "Check selected settings and explicit effort against the listed variant"],
  inventory: ["Model inventory", "PA could not confirm a complete current agy models listing for the same executable", "Ask the installation owner to verify agy on PATH and its model inventory"],
  selection: ["Model availability", "The exact variant is absent or the family has no supported level at or below the request", "Check the requested variant or family and level against the current inventory"],
} as const;

function blocked(problem: keyof typeof problems, notice?: string, tracking = false) {
  const [source, reason, correction] = problems[problem];
  const diagnostic = formatBoundedFiveFieldDiagnostic({
    condition: "PA did not start an agy job" + (notice ? ". " + notice.replace(/\.$/, "") : ""),
    source, reason,
    correction: correction + ". Impact: " + (problem === "result" || problem === "inventory" || problem === "launch" ? "none" : "read-only") +
      ". Actor: operator. Approval: none. Prerequisite: the original request",
    resumeAction: problem === "launch" ? "Wait for verified safety support before requesting a start. PA rechecks admission then"
      : tracking ? "After correcting the cause, retry the explicit tracking request. PA checks the launch again"
      : "Repeat the preview after the owner confirms the request and prerequisites. Protected starts remain disabled",
  });
  return { error: "agy session did not start.\n" + diagnostic };
}

export function planAgy(args: readonly string[], owner?: DeclarationOwner): { output: string } | { error: string } {
  if (args.length === 1 && ["help", "-h", "--help"].includes(args[0])) return { output: help };
  const options = parseAgyOptions(args);
  if (!options) return blocked("options");
  let notice;
  try { notice = resultNotice(options, owner); } catch { return blocked("result"); }
  if (!notice) return blocked("result");
  // Preview is side-effect free apart from the metadata query.
  if (options["tracking-only"]) return blocked("tracking");
  if (!options["dry-run"]) return blocked("launch", notice);
  if (options["ticket-worktree"] && !options.ticket) return blocked("worktree");
  let team, mode;
  try {
    team = options.team ? loadTeamConfig(options.team, undefined, "tracked") : undefined;
    mode = team ? resolveDeployMode(team, options.mode) : undefined;
    if (mode?.document_profile || mode?.capability_policy ||
        mode?.session_kind === "managed" || mode?.requires?.length ||
        (mode?.require_ticket !== undefined && typeof mode.require_ticket !== "boolean")) return blocked("team");
  } catch { return blocked("team"); }
  if (!validContext(options, process.env.PA_TICKET_ID, !!mode?.require_ticket)) return blocked("context");
  let intent;
  try { intent = agyIntent(options, team, mode); } catch { return blocked("model"); }
  if (!intent) return blocked("model");
  let ids;
  try { ids = currentInventory(); } catch { return blocked("inventory"); }
  if (!ids) return blocked("inventory");
  const selected = selectAgyModel(intent, ids.ids);
  if (!selected) return blocked("selection");
  const argv = ["agy", "--model", selected.model, options.headless ? "-p" : "-i", "<private prompt>"];
  return { output: [
    `Proposed ${options.headless ? "headless" : "interactive"} agy session. No job started.`,
    notice,
    `Checkout: ${options["ticket-worktree"] ? "ticket worktree requested" : "current directory"}. No checkout change.`,
    team ? "Team settings selected. Context delivery is unverified." : "No team selected.",
    `Requested: ${intent.requested}, effort ${intent.level}.`,
    `Selected: ${selected.model}, effort ${selected.level}.`,
    ...(selected.level === intent.level ? [] : ["The requested level is unavailable. Preview uses the highest lower level in this family. Check the selection before relying on it."]),
    "Proposed command: " + argv.join(" "),
    "Review the selection. Applied effort and safety protections are unverified. Protected starts remain disabled.",
  ].join("\n") };
}

export async function runAgy(args: readonly string[]): Promise<number> {
  const options = parseAgyOptions(args);
  const plan = options?.["tracking-only"] ? await trackAgy(options) : planAgy(args);
  if (typeof plan === "number") return plan;
  if ("error" in plan) { process.stderr.write(plan.error + "\n"); return 1; }
  process.stdout.write(plan.output + "\n");
  return 0;
}

async function trackAgy(options: AgyOptions): Promise<number | { error: string }> {
  if (options["dry-run"] || options.team || options.mode || options["ticket-worktree"] ||
      options.result || options["result-ref"]) return blocked("tracking", undefined, true);
  if ((options.headless && !options.objective) ||
      (options.objective && (options.objective.includes("\0") || Buffer.byteLength(options.objective) > 64 * 1024))) {
    return blocked("objective", undefined, true);
  }
  if (!validContext(options, process.env.PA_TICKET_ID, false)) return blocked("context", undefined, true);
  let intent, inventory;
  try { intent = agyIntent(options); } catch { return blocked("model", undefined, true); }
  if (!intent) return blocked("model", undefined, true);
  try { inventory = currentInventory(); } catch { return blocked("inventory", undefined, true); }
  if (!inventory) return blocked("inventory", undefined, true);
  const selected = selectAgyModel(intent, inventory.ids);
  if (!selected) return blocked("selection", undefined, true);
  const { runAgyTracking } = await import("./agy-tracking.js");
  return runAgyTracking(options, inventory.executable, selected.model, [
    "PA tracking only. PA hooks and protection are absent. Ordinary native permissions apply.",
    "PA records deployment activity and headless output. Managed workflows are unavailable.",
    undeclared,
    `Requested: ${intent.requested}, effort ${intent.level}. Selected: ${selected.model}, effort ${selected.level}.`,
    ...(intent.level === selected.level ? [] : ["The requested level is unavailable. PA selected the highest lower level in the same family."]),
    "Applied effort is unverified.",
  ]);
}
