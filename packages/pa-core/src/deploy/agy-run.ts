import { formatBoundedFiveFieldDiagnostic, MAX_REPOSITORY_DIAGNOSTIC_CHARS } from "../repos.js";
import { loadTeamConfig } from "../teams/index.js";
import { resolveDeployMode } from "./control.js";
import { currentInventory, type InventoryProblem } from "./agy-inventory.js";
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
  --model NAME         neon (default), carbon, hydrogen, helium or a supported exact variant:
                       gemini-4-neon-LEVEL, gemini-4-carbon-LEVEL, gemini-4-hydrogen-LEVEL
                       or gemini-helium-LEVEL.
  --effort LEVEL       low, medium (default), high, xhigh or max. A family may use a lower level.
  --tracking-only      Optional compatibility flag for a live session.
  --dangerously-skip-permissions
                       For this run only, ask agy to approve every tool permission request
                       without prompting. Works interactive and headless. Tools can then change
                       or expose anything agy can reach. PA adds --no-server to request a
                       dedicated helper, which is not a sandbox. Use only in an environment
                       you have isolated. PA does not check isolation. PA starts nothing
                       unless agy lists both options.

With authorized access to the same working installation, run agy models privately to
inspect listed IDs. PA selects only supported variants of the four supported families.
A separate query can differ.

PA hooks are absent. Ordinary native permissions apply unless you choose to skip them.
Use pa status with the deployment ID.
Headless output goes to a private headless.log.
${undeclared}

  --dry-run            Preview model selection without starting a job.
Only available in preview:
  --ticket-worktree    Propose a checkout for an explicit --ticket.
  --result answer-only Expect only an answer.
  --result-ref REF     Require a verified declaration. Live references are unavailable.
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
  model: ["Model settings", "PA could not read a valid model and effort pair from the command, mode, team or PA settings. Use neon, carbon, hydrogen, helium or their supported exact variants. An explicit effort must match an exact ID", "Check the request and selected settings with the configuration owner. Compare with pa run agy --help for supported names and effort levels"],
  selection: ["Model availability", "The exact variant is absent or this family has no listed level at or below your request", "If authorized, run agy models privately. Compare only the listed variants of neon, carbon, hydrogen or helium with the intended ID and effort"],
} as const;

const retries: Partial<Record<keyof typeof problems, string>> = {
  model: "Retry after the settings are readable and supported. PA checks again",
  selection: "Retry when the intended choice is available. PA checks again",
};

/** The headline and the final newline count toward the output limit too. */
function refusal(fields: Parameters<typeof formatBoundedFiveFieldDiagnostic>[0]) {
  const headline = "agy session did not start.\n";
  return { error: headline + formatBoundedFiveFieldDiagnostic(fields, MAX_REPOSITORY_DIAGNOSTIC_CHARS - headline.length - 1) };
}

function blocked(problem: keyof typeof problems, notice?: string) {
  const [source, reason, correction] = problems[problem];
  return refusal({
    condition: "PA did not start an agy job" + (notice ? ". " + notice.replace(/\.$/, "") : ""),
    source, reason,
    correction: correction + ". Impact: " + (problem === "result" ? "none" : "read-only") +
      ". Actor: operator. Approval: none. Prerequisite: " + (problem === "selection" ? "access to the same installation" : "the original request"),
    resumeAction: retries[problem] ?? "After correcting the request or its prerequisites, retry the command. PA checks the request again",
  });
}

const inventoryProblems: Record<InventoryProblem, readonly [reason: string, ask: string, retry: string, inspect?: true]> = {
  unavailable: ["PA could not locate a usable agy executable, so it could not request models",
    "Ask the installation owner to check the agy installation and command search path", "Retry once the owner confirms PA can find agy"],
  changed: ["PA could no longer verify the same agy executable after the query, so it discarded the list",
    "Ask the installation owner to check whether the active agy installation changed", "Retry once the owner confirms the same installation is available throughout the check"],
  timeout: ["The model query timed out at 60 seconds, so PA has no verified list",
    "Ask the service owner to investigate model list response time", "Retry once the owner confirms the listing completes within 60 seconds", true],
  command: ["The model query failed, so PA could not verify the list",
    "Ask the installation owner to investigate why the model query failed", "Retry once the query can complete successfully", true],
  oversize: ["The model query exceeded the 32 KiB output limit, so PA discarded the result",
    "Ask the PA maintainer to review the output size and supported limit", "Retry once the maintainer confirms the output fits the supported limit"],
  stderr: ["The model query wrote an unexpected diagnostic, so PA could not verify the list",
    "Ask the installation owner to review why the model query emitted an unexpected diagnostic", "Retry once the command returns only expected diagnostics"],
  malformed: ["PA received an invalid model list, so it could not verify the selection",
    "Ask the PA maintainer to check the model list format and duplicate entries", "Retry once the maintainer confirms the list is valid", true],
  empty: ["The model query returned no entries, so PA cannot select a model",
    "Ask the installation owner to check why the model list is empty", "Retry once the model query returns a valid list", true],
  unknown: ["PA could not verify the model list. The cause is unknown",
    "Ask the PA maintainer to investigate the model check", "Retry once the maintainer confirms the check can be repeated"],
};

// Takes the closed cause only. Output of the query never reaches this message.
function unlisted(problem: InventoryProblem) {
  const [reason, ask, retry, inspect] = inventoryProblems[problem];
  return refusal({
    condition: "PA did not start an agy job", source: "Model inventory", reason,
    correction: ask + ". Impact: none. Actor: operator. Approval: none. Prerequisite: original request" +
      (inspect ? ". If authorized, run agy models privately. Impact: read-only. Actor: operator. Approval: none. Prerequisite: same installation" : ""),
    resumeAction: retry + ". PA checks again",
  });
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
  return refusal({
    condition: "PA did not start an agy job",
    source: "Permission option support",
    reason: cause + `. PA cannot confirm support for ${skipPermissions}`,
    correction: "Check the output of agy --help with the installation owner. Impact: read-only. Actor: operator. " +
      "Approval: none. Prerequisite: access to the selected agy installation",
    resumeAction: "Retry the command once support is confirmed. PA repeats every check",
  });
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
  const inventory = currentInventory();
  if (typeof inventory === "string") return unlisted(inventory);
  const selected = selectAgyModel(intent, inventory.ids);
  if (!selected) return blocked("selection");
  if (skip) {
    const support = checkSkipSupport(inventory.executable);
    if (support !== "supported") return unsupported(support);
  }
  return { team, mode, intent, selected, executable: inventory.executable, notice, skip };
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
      (skip ? skipWarning : "A live run uses native permissions without PA hooks."),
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
  const { team, mode, intent, selected, executable, notice, skip } = plan;
  const { runAgyTracking } = await import("./agy-tracking.js");
  return runAgyTracking(options, executable, selected.model, [
    "PA tracking only. " + (skip ? skipWarning : "PA hooks and protection are absent. Ordinary native permissions apply."),
    "PA records deployment activity and headless output. Managed workflows are unavailable.",
    notice,
    `Requested: ${intent.requested}, effort ${intent.level}. Selected: ${selected.model}, effort ${selected.level}.`,
    ...(intent.level === selected.level ? [] : ["The requested level is unavailable. PA selected the highest lower level in the same family."]),
    "Applied effort is unverified.",
  ], team, mode);
}
