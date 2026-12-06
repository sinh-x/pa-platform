import { operatorTerminal, type OperatorTerminal } from "../../operator-terminal.js";
import { assertUnmanagedOperator } from "../../operator-origin.js";
import { formatBoundedFiveFieldDiagnostic } from "../../repos.js";
import { parseSensitiveRules, ProjectSensitivePolicyAuthority, SensitivePolicyError } from "../../project-sensitive-policy.js";
import { parseReviewEvidenceJson } from "../../validation/review-contract.js";
import { workflowObject } from "../../deploy/prepared-workflow.js";
import type { CliIo } from "../utils.js";

/** Trusted native CLI test seam only; never supplied by argv/tool JSON. */
export interface SensitivePolicyCliHost {
  authority?: ProjectSensitivePolicyAuthority;
  terminal?: OperatorTerminal;
  assertOperator?: () => void;
}
const reasons: Record<string, string> = {
  POLICY_REQUEST: "The bounded pattern, permission, version or request grammar is invalid.",
  POLICY_OPERATOR: "A managed agent or descendant cannot change operator policy.",
  POLICY_CONTEXT: "Registered canonical project identity could not be established.",
  POLICY_STALE: "Another policy version won; this replacement was not published.",
  POLICY_REPLAY: "This durable request identity already names a different intent.",
  POLICY_TERMINAL: "An interactive native operator terminal is required. This attempt did not begin publication.",
  POLICY_LIMIT: "The journal cannot accept this replacement: its final slot is reserved for full removal; a retired empty journal supports inspection/replay only. Preserve history and inspect current state before requesting owner reconciliation.",
  POLICY_UNAVAILABLE: "Protected state is unavailable or publication is uncertain. Preserve the original request and inspect it before retrying.",
};
/** Pure public diagnostic: no exception prose, paths, rules, IO or probes. */
export function sensitivePolicyDiagnostic(error: unknown, operation: "status" | "replace" = "replace"): string {
  let code = "POLICY_UNAVAILABLE";
  try {
    if (error instanceof SensitivePolicyError) {
      const candidate = Object.getOwnPropertyDescriptor(error, "code")?.value;
      if (typeof candidate === "string" && Object.hasOwn(reasons, candidate)) code = candidate;
    }
  } catch { /* Hostile unknown errors cannot become public cause text. */ }
  if (operation === "status") {
    const reason = code === "POLICY_CONTEXT" ? "Registered canonical project identity could not be established"
      : code === "POLICY_REQUEST" ? "The read-only project/request grammar is invalid"
        : "Protected policy state or the inspection outcome could not be established; no replacement was requested";
    return "Sensitive-file policy inspection did not complete.\n" + formatBoundedFiveFieldDiagnostic({
      condition: `Read-only policy inspection is incomplete (${code})`,
      source: "Native project-sensitive policy reader",
      reason,
      correction: "Ask the operator/security owner to inspect registered project identity and protected-state availability. Impact: read-only. Actor: operator. New approval: not required for inspection. Prerequisite: preserve existing history and do not change guards",
      resumeAction: "After owner correction, repeat read-only policy inspection. Inspection does not change rules, grant access or request a replacement",
    }, 1900);
  }
  const terminal = code === "POLICY_TERMINAL";
  const uncertain = code === "POLICY_UNAVAILABLE";
  const headline = uncertain ? "Sensitive-file policy outcome is unavailable.\n" : "Sensitive-file policy replacement was not published.\n";
  return headline + formatBoundedFiveFieldDiagnostic({
    condition: uncertain ? `Publication is unproven; inspect the original request (${code})` : `This replacement attempt did not publish a policy (${code})`,
    source: "Native project-sensitive policy owner",
    reason: reasons[code]!,
    correction: terminal
      ? "Use an interactive native operator terminal outside managed agents. Impact: none. Actor: operator. New approval: not required to open the terminal; replacement needs exact confirmation. Prerequisite: supported foreground terminal and unmanaged origin"
      : "Ask the operator/security owner to inspect the same project, version and original request. Impact: read-only. Actor: operator. New approval: not required to inspect; policy changes require foreground confirmation. Prerequisite: preserve existing evidence and do not change guards",
    resumeAction: terminal
      ? "In that terminal, inspect current policy and the original request first. A not-yet-published replacement is rechecked and requires foreground confirmation; a historical result must not be regranted"
      : "After owner reconciliation, inspect current policy and the original request before proposing a replacement. Any replacement is rechecked and requires exact foreground confirmation; do not blindly replay an uncertain effect",
  }, 2000 - headline.length);
}
export async function runSensitivePolicyCommand(args: string[], io: Required<CliIo>, host: SensitivePolicyCliHost = {}): Promise<number> {
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) {
    io.stdout("sensitive-policy status <registered-project-key> [original-request-id]\nsensitive-policy replace <registered-project-key> <expected-version> <request-id> <rules-json>\nRules: [{\"id\":\"test-env\",\"pattern\":\"**/test.env\",\"permissions\":[\"read\",\"write\"]}]. A consume-only rule uses permissions [\"consume\"] and a profileSha256 for the exact test profile. No default rules. [] removes all rules. Rules persist until changed in the operator terminal; no --yes or approval prefix. Foundation only: saving a rule does not register a profile or enable file or command access.");
    return 0;
  }
  try {
    if (!(args[0] === "status" && [2, 3].includes(args.length)) && !(args[0] === "replace" && args.length === 5)) throw new SensitivePolicyError("POLICY_REQUEST");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(args[1]!)) throw new SensitivePolicyError("POLICY_REQUEST");
    const authority = host.authority ?? new ProjectSensitivePolicyAuthority();
    if (args[0] === "status") {
      io.stdout(JSON.stringify({ project: authority.identify(args[1]!), current: authority.inspect(args[1]!),
        ...(args[2] ? { originalRequest: authority.inspectRequest(args[1]!, args[2]) } : {}), effectsEnabled: false })); return 0;
    }
    try { (host.assertOperator ?? assertUnmanagedOperator)(); } catch { throw new SensitivePolicyError("POLICY_OPERATOR"); }
    if (!/^[a-f0-9]{64}$/.test(args[2]!) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(args[3]!) || Buffer.byteLength(args[4]!) > 32768) throw new SensitivePolicyError("POLICY_REQUEST");
    let rules;
    try {
      const wrapped = workflowObject(parseReviewEvidenceJson(Buffer.from(`{"rules":${args[4]!}}`), "sensitive policy rules"), ["rules"]);
      rules = parseSensitiveRules(wrapped.rules);
    }
    catch { throw new SensitivePolicyError("POLICY_REQUEST"); }
    const project = authority.identify(args[1]!);
    if (authority.inspectRequest(args[1]!, args[3]!)) {
      const originalRequest = authority.replace(args[1]!, args[2]!, args[3]!, rules, project);
      io.stdout(JSON.stringify({ originalRequest, current: authority.inspect(args[1]!), replayed: true, effectsEnabled: false })); return 0;
    }
    const current = authority.inspect(args[1]!);
    if (current.version !== args[2]) throw new SensitivePolicyError("POLICY_STALE");
    if (current.policy && (current.policy.sequence >= 1000 || (current.policy.sequence === 999 && rules.length !== 0))) throw new SensitivePolicyError("POLICY_LIMIT");
    const terminal = host.terminal ?? operatorTerminal();
    let confirmed: boolean;
    try {
      terminal.assertAvailable();
      terminal.display(`Project: ${project.key}\nCanonical project root: ${project.root}\nCurrent policy version: ${current.version}\nJournal sequence: ${current.policy?.sequence ?? 0}/1000. The final slot is reserved for full removal; a retired empty journal accepts no new replacements.\nOriginal request: ${args[3]}\nReplacement rules:\n${JSON.stringify(rules, null, 2)}\nPatterns are anchored to each authenticated project worktree. A globstar directory prefix matches zero or more directories, including root and future matching files. Read covers metadata and filtered content, not env consumption. Consume-only rules name one exact test profile digest; they do not grant direct reads or writes, register a profile, or authorize arbitrary execution. Write does not imply read; inspecting edits require both. No delete, rename, staging or unfiltered disclosure. Rules persist without TTL until human change/removal. Already-admitted effects are not undone by removal.\nIMPORTANT: This is the policy foundation only; no file or command effect consumer is enabled. Existing guards remain active.\n`);
      confirmed = await terminal.confirm("Type REPLACE to persist exactly this replacement (CANCEL otherwise): ", "REPLACE");
    } catch { throw new SensitivePolicyError("POLICY_TERMINAL"); }
    if (!confirmed) {
      io.stdout("This replacement was cancelled; it did not publish a policy."); return 1;
    }
    // Native identity/version/origin is rechecked after the human decision.
    const saved = authority.replace(args[1]!, args[2]!, args[3]!, rules, project);
    io.stdout(JSON.stringify({ ...saved, effectsEnabled: false })); return 0;
  } catch (error) { io.stderr(sensitivePolicyDiagnostic(error, args[0] === "status" ? "status" : "replace")); return 1; }
}
