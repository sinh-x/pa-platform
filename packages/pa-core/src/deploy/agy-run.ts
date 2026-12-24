import { formatBoundedFiveFieldDiagnostic } from "../repos.js";
import { loadTeamConfig } from "../teams/index.js";
import { resolveDeployMode } from "./control.js";
import { currentInventory } from "./agy-inventory.js";
import { agyIntent, selectAgyModel } from "./agy-model.js";
import { parseAgyOptions, resultNotice, undeclared, validContext, type DeclarationOwner } from "./agy-options.js";

const help = `Preview an agy session. Interactive and headless starts are disabled.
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

Preview checks agy models metadata only. Native options are refused.
Review the proposed selection. Safety checks and applied effort remain unverified.`;

const problems = {
  options: ["Option check", "An option is unknown, repeated or missing a valid value. Native arguments are unsupported", "Compare the options with pa run agy --help"],
  result: ["Result declaration", "The result selection conflicts with the request or cannot be verified", "Ask the assignment owner to confirm required results. Keep any mandatory declaration"],
  launch: ["Launch safety check", "PA has no verified protection for interactive or headless agy work. Both starts are disabled", "Ask the PA safety owner about launch qualification"],
  team: ["Team and mode check", "The team or mode is unavailable or requires capabilities agy cannot verify", "Check the selected team and mode with the team owner"],
  context: ["Ticket and session check", "A mode needs a team, headless work needs a team or objective, and a ticket must be valid when supplied or required", "Compare the request with pa run agy --help and the selected mode’s ticket requirement"],
  worktree: ["Checkout check", "A ticket worktree needs an explicit --ticket even when a ticket is inherited", "Check the intended ticket ID"],
  model: ["Model settings", "PA could not read a valid model and effort pair. An explicit effort must agree with an exact variant", "Check selected settings and explicit effort against the listed variant"],
  inventory: ["Model inventory", "PA could not confirm a complete current agy models listing for the same executable", "Ask the installation owner to verify agy on PATH and its model inventory"],
  selection: ["Model availability", "The exact variant is absent or the family has no supported level at or below the request", "Check the requested variant or family and level against the current inventory"],
} as const;

function blocked(problem: keyof typeof problems, notice?: string) {
  const [source, reason, correction] = problems[problem];
  const diagnostic = formatBoundedFiveFieldDiagnostic({
    condition: "PA did not start an agy job" + (notice ? ". " + notice.replace(/\.$/, "") : ""),
    source, reason,
    correction: correction + ". Impact: " + (problem === "result" || problem === "inventory" || problem === "launch" ? "none" : "read-only") +
      ". Actor: operator. Approval: none. Prerequisite: the original request",
    resumeAction: problem === "launch" ? "Wait for verified safety support before requesting a start. PA rechecks admission then"
      : "Repeat the preview after the owner confirms the request and prerequisites. Live starts remain disabled",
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
  // The adapter has no native launch path. Stop before configuration or metadata.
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
  const selected = selectAgyModel(intent, ids);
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
    "Review the selection. Applied effort and safety protections are unverified. Live starts remain disabled.",
  ].join("\n") };
}

export function runAgy(args: readonly string[]): number {
  const plan = planAgy(args);
  if ("error" in plan) { process.stderr.write(plan.error + "\n"); return 1; }
  process.stdout.write(plan.output + "\n");
  return 0;
}
